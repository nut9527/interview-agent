package cn.edu.whu.zhizhida.interview;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.doReturn;
import static org.mockito.Mockito.when;

import cn.edu.whu.zhizhida.ai.api.ModelUsage;
import cn.edu.whu.zhizhida.ai.api.ToolCallingChatClient;
import cn.edu.whu.zhizhida.common.Sha256;
import cn.edu.whu.zhizhida.interview.api.InterviewAgentState;
import cn.edu.whu.zhizhida.interview.api.InterviewMaterialAnalysisAccess;
import cn.edu.whu.zhizhida.interview.api.InterviewPlanningContext;
import cn.edu.whu.zhizhida.interview.api.InterviewRun;
import cn.edu.whu.zhizhida.interview.api.InterviewSession;
import cn.edu.whu.zhizhida.interview.api.InterviewState;
import cn.edu.whu.zhizhida.interview.api.InterviewTraining;
import cn.edu.whu.zhizhida.interview.api.KnowledgeSnapshot;
import cn.edu.whu.zhizhida.interview.domain.InterviewAgentPolicy;
import cn.edu.whu.zhizhida.interview.execution.InterviewRunStore;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.context.bean.override.mockito.MockitoSpyBean;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * Replays exact rejected synthetic provider responses through the real Worker with a bounded
 * repair.
 */
@SpringBootTest(
        webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT,
        properties = {
            "ai.provider=deepseek",
            "interview.runs.worker-enabled=false",
            // 逐字回放旧协议录制响应，保留原始哈希与拒绝原因。
            "interview.runs.claim-binding-enabled=false",
            "interview.runs.decision-protocol=phased-v2",
            "interview.runs.loop-policy=A1",
            "interview.material-analysis.enabled=true",
            "interview.shadow-review.enabled=false",
            "knowledge.material-analysis.worker-enabled=false",
            "spring.test.mockmvc.print=none"
        })
class OrderArchivedOutputRepairIT extends InterviewRunScenario {
    @MockitoBean ToolCallingChatClient client;
    @MockitoSpyBean InterviewMaterialAnalysisAccess material;
    @Autowired InterviewSessionRepository sessions;
    @Autowired InterviewRunModel model;

    @ParameterizedTest(name = "replays rejected order branch {0}")
    @ValueSource(strings = {"A", "B"})
    void rejectsArchivedOutputThenCommitsOnlyCorrectedCandidate(String branch) throws Exception {
        JsonNode fixture;
        try (var stream = getClass().getResourceAsStream("/order-archived-output-repair.json")) {
            assertThat(stream).isNotNull();
            fixture = objectMapper.readTree(stream);
        }
        var sample =
                fixture.path("samples").values().stream()
                        .filter(item -> branch.equals(item.path("branch").asString()))
                        .findFirst()
                        .orElseThrow();
        String answer = sample.path("answer").asString();
        String original = sample.path("initialFinal").asString();
        String recordedAction = sample.path("action").asString();
        assertThat(Sha256.hex(original)).isEqualTo(sample.path("initialSha256").asString());
        assertThat(Sha256.hex(recordedAction)).isEqualTo(sample.path("actionSha256").asString());
        assertThat(Sha256.hex(sample.path("priorRepairFinal").asString()))
                .isEqualTo(sample.path("priorRepairSha256").asString());

        var documents = new ArrayList<KnowledgeSnapshot>();
        for (var input : fixture.path("materials")) documents.add(upload(input));
        var session = seed(fixture.path("question").asString(), List.copyOf(documents));
        var archived =
                objectMapper.treeToValue(
                        fixture.path("finding"), InterviewMaterialAnalysisAccess.Finding.class);
        var left = rebind(archived.left(), documents);
        var right = rebind(archived.right(), documents);
        var finding =
                new InterviewMaterialAnalysisAccess.Finding(
                        archived.id(), archived.kind(), left, right, archived.clarification());
        doReturn(List.of(finding)).when(material).find(owner, documents);

        String action =
                recordedAction
                        .replace(key(archived.left()), key(left))
                        .replace(key(archived.right()), key(right));
        var correction = (ObjectNode) sample.path("correctedFinal").deepCopy();
        var references = InterviewAssessmentSources.references(owner, session.agent().training());
        var anchors =
                InterviewCitationAnchors.catalog(
                        List.of(new InterviewSession.InterviewTurn("user", answer)), references);
        for (var item : correction.at("/result/assessment/detail/items")) {
            for (var citation : item.path("citations")) {
                String sourceKey =
                        citation.path("sourceKey")
                                .asString()
                                .replace(key(archived.left()), key(left))
                                .replace(key(archived.right()), key(right));
                String quote = citation.path("quote").asString();
                var anchor =
                        anchors.stream()
                                .filter(
                                        value ->
                                                value.sourceKey().equals(sourceKey)
                                                        && value.content().contains(quote))
                                .findFirst()
                                .orElseThrow();
                ((ObjectNode) citation)
                        .put("sourceKey", sourceKey)
                        .put("anchorId", anchor.anchorId());
            }
        }

        when(client.configuration())
                .thenReturn(
                        new ToolCallingChatClient.Config("order-repair-replay", "disabled", "v1"));
        var requests = new AtomicInteger();
        when(client.complete(any()))
                .thenAnswer(
                        invocation -> {
                            ToolCallingChatClient.Request request = invocation.getArgument(0);
                            return switch (requests.incrementAndGet()) {
                                case 1 -> response(action);
                                case 2 -> response(original);
                                case 3 -> {
                                    assertThat(request.toolsAllowed()).isFalse();
                                    assertThat(
                                                    request.messages()
                                                            .getLast()
                                                            .path("content")
                                                            .asString())
                                            .contains(
                                                    "\"code\":\""
                                                            + sample.path("expectedCode").asString()
                                                            + "\"",
                                                    "\"path\":\""
                                                            + sample.path("expectedPath").asString()
                                                            + "\"");
                                    if (branch.equals("B")) {
                                        assertThat(
                                                        request.messages()
                                                                .getLast()
                                                                .path("content")
                                                                .asString())
                                                .contains(
                                                        "EXPRESSION",
                                                        "NOT_OBSERVED",
                                                        "INSUFFICIENT");
                                    }
                                    var waiting =
                                            sessions.findById(owner, session.sessionId())
                                                    .orElseThrow();
                                    assertThat(waiting.turns())
                                            .containsExactlyElementsOf(session.turns());
                                    assertThat(waiting.agent().evaluations()).isEmpty();
                                    yield response(correction.toString());
                                }
                                default ->
                                        throw new AssertionError(
                                                "Worker exceeded the one FINAL repair allowance");
                            };
                        });

        String runId = acceptArchivedAnswer(session, answer);
        runSuccessfully(runId);
        var run = store.get(owner, runId);
        assertThat(run.repairs()).isEqualTo(1);
        assertThat(run.attempts()).isEqualTo(3);
        assertThat(requests).hasValue(3);
        var checkpoint = objectMapper.readTree(run.checkpoint());
        assertThat(checkpoint.path("evidenceReview"))
                .isEqualTo(objectMapper.readTree(action).path("checks"));
        var saved = sessions.findById(owner, session.sessionId()).orElseThrow();
        assertThat(saved.turns().stream().filter(turn -> "user".equals(turn.speaker())))
                .extracting(InterviewSession.InterviewTurn::content)
                .containsExactly(answer);
        assertThat(saved.turns().getLast().content())
                .isEqualTo(correction.at("/result/nextQuestion").asString());
        assertThat(saved.agent().evaluations())
                .singleElement()
                .satisfies(
                        evaluation -> {
                            assertThat(evaluation.materialReview().status().name())
                                    .isEqualTo(correction.at("/materialCheck/status").asString());
                            assertThat(evaluation.materialReview().finding()).isEqualTo(finding);
                            var items = evaluation.assessment().detail().items();
                            for (var dimension : sample.path("unsupportedDimensions")) {
                                assertThat(items)
                                        .filteredOn(
                                                item ->
                                                        item.dimension()
                                                                .name()
                                                                .equals(dimension.asString()))
                                        .singleElement()
                                        .satisfies(
                                                item -> {
                                                    assertThat(item.status().name())
                                                            .isEqualTo("NOT_OBSERVED");
                                                    assertThat(item.claim().status().name())
                                                            .isEqualTo("INSUFFICIENT");
                                                    assertThat(item.citations()).isEmpty();
                                                });
                            }
                            if (branch.equals("B")) {
                                assertThat(items)
                                        .filteredOn(
                                                item ->
                                                        item.dimension()
                                                                .name()
                                                                .equals("TECHNICAL_CORRECTNESS"))
                                        .singleElement()
                                        .satisfies(
                                                item -> {
                                                    assertThat(item.claim().status().name())
                                                            .isEqualTo("SUPPORTED");
                                                    assertThat(item.citations()).hasSize(2);
                                                });
                            }
                        });
    }

    @ParameterizedTest(name = "independent round-two repair of {0}")
    @ValueSource(strings = {"staleAnswerFinal", "reusedProbeFinal"})
    void repairsArchivedSecondRoundWithoutReusingEvidenceOrProbe(String failure) throws Exception {
        JsonNode fixture;
        try (var stream = getClass().getResourceAsStream("/order-round-two-archived-repair.json")) {
            assertThat(stream).isNotNull();
            fixture = objectMapper.readTree(stream);
        }
        var responses = fixture.path("responses");
        var documents = new ArrayList<KnowledgeSnapshot>();
        for (var input : fixture.path("materials")) documents.add(upload(input));
        var opening =
                seed(
                        fixture.path("question").asString(),
                        List.copyOf(documents),
                        InterviewTraining.Topic.CONCURRENCY);
        var archived =
                objectMapper.treeToValue(
                        fixture.path("finding"), InterviewMaterialAnalysisAccess.Finding.class);
        var left = rebind(archived.left(), documents);
        var right = rebind(archived.right(), documents);
        var finding =
                new InterviewMaterialAnalysisAccess.Finding(
                        archived.id(), archived.kind(), left, right, archived.clarification());
        doReturn(List.of(finding)).when(material).find(owner, documents);

        String firstAnswer = fixture.path("firstAnswer").asString();
        String secondAnswer = fixture.path("secondAnswer").asString();
        String firstAction =
                archivedResponse(responses, "firstAction")
                        .replace(key(archived.left()), key(left))
                        .replace(key(archived.right()), key(right));
        String firstFinal = archivedResponse(responses, "firstFinal");
        String secondAction =
                archivedResponse(responses, "secondAction")
                        .replace(key(archived.left()), key(left))
                        .replace(key(archived.right()), key(right));
        when(client.configuration())
                .thenReturn(
                        new ToolCallingChatClient.Config("order-repair-replay", "disabled", "v1"));
        when(client.complete(any())).thenReturn(response(firstAction), response(firstFinal));
        String firstRun = acceptArchivedAnswer(opening, 1, firstAnswer);
        runSuccessfully(firstRun);
        assertThat(store.get(owner, firstRun).repairs()).isZero();
        var before = sessions.findById(owner, opening.sessionId()).orElseThrow();
        var usedProbe = before.agent().evaluations().getFirst().decision().probe();
        assertThat(usedProbe).isEqualTo(InterviewAgentState.Probe.COUNTEREXAMPLE);
        var route = new InterviewAgentPolicy().routing(before.agent(), 2, before.totalRounds());
        var nextProbe = InterviewAgentState.Probe.TRANSFER;
        assertThat(route.allowedProbes()).contains(nextProbe).doesNotContain(usedProbe);

        String original = archivedResponse(responses, failure);
        var rejected = objectMapper.readTree(original);
        var stale = failure.equals("staleAnswerFinal");
        String rejectedQuote =
                rejected.at("/result/assessment/detail/items/0/citations/0/quote").asString();
        if (stale) {
            assertThat(rejectedQuote).isEqualTo(firstAnswer);
            assertThat(secondAnswer).doesNotContain(rejectedQuote);
            // Keep the stale citation; adjust only the probe so this case isolates the source
            // guard.
            ((ObjectNode) rejected.at("/result/agentDecision")).put("probe", nextProbe.name());
        } else {
            assertThat(secondAnswer).contains(rejectedQuote);
            assertThat(rejected.at("/result/agentDecision/probe").asString())
                    .isEqualTo(usedProbe.name());
        }
        var corrected =
                (ObjectNode) objectMapper.readTree(archivedResponse(responses, "reusedProbeFinal"));
        ((ObjectNode) corrected.at("/result/agentDecision")).put("probe", nextProbe.name());
        var correctedCitation =
                (ObjectNode) corrected.at("/result/assessment/detail/items/0/citations/0");
        String fixedQuote =
                objectMapper.readTree(secondAction).at("/checks/0/evidence/0/quote").asString();
        correctedCitation.put("quote", fixedQuote);
        assertThat(secondAnswer).contains(fixedQuote);
        var latestAnchor =
                InterviewCitationAnchors.catalog(
                                List.of(new InterviewSession.InterviewTurn("user", secondAnswer)),
                                List.of())
                        .getFirst();
        assertThat(correctedCitation.path("anchorId").asString())
                .isEqualTo(latestAnchor.anchorId());

        var requests = new AtomicInteger();
        when(client.complete(any()))
                .thenAnswer(
                        invocation -> {
                            ToolCallingChatClient.Request request = invocation.getArgument(0);
                            return switch (requests.incrementAndGet()) {
                                case 1 -> response(secondAction);
                                case 2 -> response(stale ? rejected.toString() : original);
                                case 3 -> {
                                    assertThat(request.toolsAllowed()).isFalse();
                                    String prompt =
                                            request.messages().getLast().path("content").asString();
                                    assertThat(prompt)
                                            .contains(
                                                    "\"code\":\"SEMANTIC_MISMATCH\"",
                                                    stale
                                                            ? "\"path\":\"assessment\""
                                                            : "\"path\":\"agentDecision.probe\"",
                                                    stale ? "本轮最新回答" : nextProbe.name(),
                                                    "finalRoundControls",
                                                    "\"answeredRound\":2",
                                                    "\"latestAnswerAnchorId\":\""
                                                            + latestAnchor.anchorId()
                                                            + "\"",
                                                    "\"allowedActions\":"
                                                            + objectMapper.writeValueAsString(
                                                                    route.allowedActions()),
                                                    "\"allowedProbes\":"
                                                            + objectMapper.writeValueAsString(
                                                                    route.allowedProbes()));
                                    var waiting =
                                            sessions.findById(owner, opening.sessionId())
                                                    .orElseThrow();
                                    assertThat(waiting.turns())
                                            .containsExactlyElementsOf(before.turns());
                                    assertThat(waiting.agent().evaluations()).hasSize(1);
                                    yield response(corrected.toString());
                                }
                                default ->
                                        throw new AssertionError(
                                                "Worker exceeded the one FINAL repair allowance");
                            };
                        });

        String secondRun = acceptArchivedAnswer(before, 2, secondAnswer);
        runSuccessfully(secondRun);
        var committed = store.get(owner, secondRun);
        assertThat(committed.repairs()).isEqualTo(1);
        assertThat(committed.attempts()).isEqualTo(3);
        assertThat(requests).hasValue(3);
        var saved = sessions.findById(owner, opening.sessionId()).orElseThrow();
        assertThat(saved.turns().stream().filter(turn -> "user".equals(turn.speaker())))
                .extracting(InterviewSession.InterviewTurn::content)
                .containsExactly(firstAnswer, secondAnswer);
        assertThat(saved.turns().getLast().content())
                .isEqualTo(corrected.at("/result/nextQuestion").asString());
        assertThat(saved.agent().evaluations()).hasSize(2);
        var second = saved.agent().evaluations().getLast();
        assertThat(second.decision().probe()).isEqualTo(nextProbe);
        assertThat(second.assessment().detail().evidence())
                .isNotEmpty()
                .allSatisfy(
                        evidence -> {
                            assertThat(evidence.sourceId())
                                    .isEqualTo(opening.sessionId() + ":answer:2");
                            assertThat(evidence.quote()).isNotEqualTo(firstAnswer);
                            assertThat(secondAnswer).contains(evidence.quote());
                        });
    }

    private static String archivedResponse(JsonNode responses, String name) {
        var record = responses.path(name);
        String content = record.path("content").asString();
        assertThat(Sha256.hex(content)).isEqualTo(record.path("sha256").asString());
        return content;
    }

    private ToolCallingChatClient.Response response(String content) {
        return new ToolCallingChatClient.Response(
                objectMapper.createObjectNode().put("role", "assistant").put("content", content),
                "stop",
                new ModelUsage(ModelUsage.Status.REPORTED, 10L, 10L, 20L));
    }

    private String acceptArchivedAnswer(InterviewSession session, String answer) {
        return acceptArchivedAnswer(session, 1, answer);
    }

    private String acceptArchivedAnswer(InterviewSession session, int round, String answer) {
        var payload = new InterviewRun.Answer(UUID.randomUUID().toString(), round, answer);
        var input = objectMapper.createObjectNode();
        input.set("answer", objectMapper.valueToTree(payload));
        input.put("sessionHash", Sha256.hex(objectMapper.writeValueAsString(session)));
        return store.accept(
                        owner,
                        "ANSWER",
                        payload.requestId(),
                        Sha256.hex(input.toString()),
                        session.sessionId(),
                        round,
                        () ->
                                new InterviewRunStore.Fixed(
                                        session.sessionId(),
                                        input.toString(),
                                        model.configuration(),
                                        "TOOL"))
                .id();
    }

    private static String key(InterviewMaterialAnalysisAccess.Side side) {
        return "knowledge/" + side.documentId() + "/" + side.chunkId();
    }

    private static InterviewMaterialAnalysisAccess.Side rebind(
            InterviewMaterialAnalysisAccess.Side archived, List<KnowledgeSnapshot> documents) {
        for (var document : documents)
            for (var excerpt : document.excerpts())
                if (excerpt.content().contains(archived.quote()))
                    return new InterviewMaterialAnalysisAccess.Side(
                            document.id(),
                            document.version(),
                            excerpt.chunkId(),
                            archived.quote(),
                            archived.condition());
        throw new AssertionError("The archived material quote is missing");
    }

    private KnowledgeSnapshot upload(JsonNode input) throws Exception {
        var saved =
                performPost(
                        "/api/knowledge/documents",
                        Map.of(
                                "title",
                                input.path("title").asString(),
                                "content",
                                input.path("text").asString()),
                        token);
        assertThat(saved.getResponse().getStatus()).isEqualTo(200);
        var row = objectMapper.valueToTree(dataMap(saved));
        var excerpts = new ArrayList<KnowledgeSnapshot.Excerpt>();
        for (var chunk : row.path("chunks"))
            excerpts.add(
                    new KnowledgeSnapshot.Excerpt(
                            chunk.path("id").asString(),
                            chunk.path("heading").asString(),
                            chunk.path("startLine").asInt(),
                            chunk.path("endLine").asInt(),
                            chunk.path("content").asString()));
        String content = row.path("content").asString();
        return new KnowledgeSnapshot(
                row.path("id").asString(),
                row.path("title").asString(),
                row.path("sourceName").asString(),
                row.path("version").asInt(),
                Sha256.hex(content),
                content,
                List.copyOf(excerpts));
    }

    private InterviewSession seed(String question, List<KnowledgeSnapshot> documents) {
        return seed(question, documents, InterviewTraining.Topic.PROJECT);
    }

    private InterviewSession seed(
            String question, List<KnowledgeSnapshot> documents, InterviewTraining.Topic topic) {
        var training = new InterviewTraining(topic, null, null, documents);
        var agent =
                new InterviewAgentPolicy()
                        .trainingPlan(
                                training,
                                new InterviewPlanningContext(
                                        "Java 后端", List.of(), List.of(), List.of(), ""),
                                "deepseek",
                                List.of(),
                                null);
        var session =
                new InterviewSession(
                                UUID.randomUUID().toString(),
                                "Java 后端",
                                null,
                                "",
                                InterviewState.WAITING_ANSWER,
                                1,
                                List.of(
                                        new InterviewSession.InterviewTurn(
                                                "interviewer", question)))
                        .withAgent(agent);
        sessions.save(owner, session);
        return session;
    }
}
