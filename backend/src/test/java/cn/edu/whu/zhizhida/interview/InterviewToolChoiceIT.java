package cn.edu.whu.zhizhida.interview;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.doAnswer;

import cn.edu.whu.zhizhida.ai.api.AiMode;
import cn.edu.whu.zhizhida.ai.api.ModelUsage;
import cn.edu.whu.zhizhida.ai.api.ToolCallingChatClient;
import cn.edu.whu.zhizhida.interview.api.InterviewPlanningContext;
import cn.edu.whu.zhizhida.interview.api.InterviewRun;
import cn.edu.whu.zhizhida.interview.api.InterviewSession;
import cn.edu.whu.zhizhida.interview.api.InterviewState;
import cn.edu.whu.zhizhida.interview.api.InterviewTraining;
import cn.edu.whu.zhizhida.interview.api.KnowledgeSnapshot;
import cn.edu.whu.zhizhida.interview.domain.InterviewAgentPolicy;
import cn.edu.whu.zhizhida.interview.execution.InterviewRunStore;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.springframework.test.context.bean.override.mockito.MockitoSpyBean;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * Same authorized snapshot, initial excerpt, opening and TOOL budget. Only the first answer varies.
 */
@SpringBootTest(
        webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT,
        properties = {
            "interview.runs.worker-enabled=false",
            "interview.runs.loop-policy=A1",
            "interview.runs.claim-binding-enabled=true",
            "interview.agent.adaptive-routing-enabled=true",
            "interview.agent.project-deep-dive-enabled=false",
            "interview.material-analysis.enabled=false",
            "interview.follow-up-goals.enabled=false",
            "interview.shadow-review.enabled=false",
            "knowledge.material-analysis.enabled=false",
            "agent.vector.enabled=false",
            "spring.test.mockmvc.print=none",
            "app.redis.namespace=${APP_REDIS_NAMESPACE}"
        })
@EnabledIfEnvironmentVariable(named = "TOOL_CHOICE_OUTPUT", matches = ".+")
class InterviewToolChoiceIT extends InterviewRunScenario {
    @Autowired InterviewSessionRepository sessions;
    @Autowired InterviewRunModel model;
    @Autowired JdbcTemplate jdbc;
    @Autowired AiMode mode;
    @MockitoSpyBean ToolCallingChatClient client;

    @DynamicPropertySource
    static void provider(DynamicPropertyRegistry properties) {
        if (!"true".equals(System.getenv("RUN_REAL_AGENT_EVAL"))) {
            properties.add("ai.provider", () -> "mock");
            return;
        }
        String proxy = System.getenv("DEEPSEEK_BASE_URL");
        if (proxy == null || !proxy.matches("http://127\\.0\\.0\\.1:[0-9]{1,5}/?"))
            throw new IllegalArgumentException("Tool choice requires its loopback budget proxy");
        properties.add("ai.provider", () -> "deepseek");
        properties.add("ai.api-key", () -> System.getenv("DEEPSEEK_API_KEY"));
        properties.add("ai.deepseek.base-url", () -> proxy);
        properties.add("ai.deepseek.model", () -> System.getenv("DEEPSEEK_MODEL"));
        properties.add("ai.deepseek.thinking", () -> "disabled");
    }

    @Test
    void recordRequestsReceiptsAndCommittedTurns() throws Exception {
        var dir = Path.of(System.getenv("TOOL_CHOICE_OUTPUT")).toRealPath();
        assertThat(dir.getParent()).isEqualTo(Path.of("..", "outputs", "tool-choice").toRealPath());
        var data = objectMapper.readTree(Files.readString(dir.resolve("input.json")));
        assertThat(data.path("partition").asString()).isEqualTo("development");
        assertThat(data.path("cases").size()).isEqualTo(data.path("probe").asBoolean() ? 1 : 3);
        var doc = upload(data);
        var training =
                new InterviewTraining(
                        InterviewTraining.Topic.valueOf(data.path("topic").asString()),
                        null,
                        null,
                        List.of(doc));
        var policy = new InterviewAgentPolicy();
        var agent =
                policy.adaptivePlan(
                        policy.trainingPlan(
                                training,
                                new InterviewPlanningContext(
                                        "Java 后端", List.of(), List.of(), List.of(), ""),
                                mode == AiMode.MODEL ? "deepseek" : "mock",
                                List.of(),
                                null));
        assertThat(agent.version()).isEqualTo(InterviewAgentPolicy.ADAPTIVE_VERSION);
        var setup = objectMapper.createObjectNode().put("agentVersion", agent.version());
        setup.set("configuration", objectMapper.readTree(model.configuration()));
        setup.set("initialExcerpts", objectMapper.valueToTree(doc.excerpts()));
        setup.putObject("knowledge")
                .put("id", doc.id())
                .put("version", doc.version())
                .put("sha256", doc.sha256());
        Files.writeString(
                dir.resolve("setup.json"), setup.toString(), StandardOpenOption.CREATE_NEW);

        // Observe the actual outbound message list before each call. Never store prompts or
        // credentials.
        var requests = objectMapper.createArrayNode();
        String replayHash = System.getenv().getOrDefault("TOOL_CHOICE_REPLAY_SHA256", "");
        doAnswer(
                        invocation -> {
                            ToolCallingChatClient.Request request = invocation.getArgument(0);
                            String messages = request.messages().toString();
                            var entry =
                                    requests.addObject()
                                            .put("attemptId", request.attemptId())
                                            .put("toolsAllowed", request.toolsAllowed())
                                            .put(
                                                    "initialVisible",
                                                    messages.contains(
                                                            data.path("initialMarker").asString()));
                            if (request.messages()
                                    .getFirst()
                                    .path("content")
                                    .asString()
                                    .contains(InterviewDecisionContract.BOUND_FINAL)) {
                                entry.put("phase", "FINAL");
                                assertThat(request.toolsAllowed()).isFalse();
                                assertThat(request.messages())
                                        .noneMatch(m -> "tool".equals(m.path("role").asString()));
                                assertThat(request.messages().get(1).path("content").asString())
                                        .doesNotContain("evidenceCatalog", "knowledgeReferences");
                                assertThat(messages).contains("checkedRules=");
                            } else entry.put("phase", "ACTION");
                            var names = entry.putArray("tools");
                            for (var definition : request.tools())
                                names.add(definition.at("/function/name").asString());
                            if (request.toolsAllowed())
                                assertThat(request.tools())
                                        .anyMatch(
                                                d ->
                                                        "search_knowledge"
                                                                .equals(
                                                                        d.at("/function/name")
                                                                                .asString()));
                            var visible = entry.putArray("withheldVisible");
                            for (var marker : data.path("withheldMarkers"))
                                if (messages.contains(marker.asString()))
                                    visible.add(marker.asString());
                            // A plan or the assistant's own text is not a tool result. Preserve the
                            // provider call ID.
                            var toolResults = entry.putArray("toolResults");
                            for (var message : request.messages()) {
                                if (!"tool".equals(message.path("role").asString())) continue;
                                var markers =
                                        toolResults
                                                .addObject()
                                                .put(
                                                        "callId",
                                                        message.path("tool_call_id").asString())
                                                .putArray("markers");
                                for (var marker : data.path("withheldMarkers"))
                                    if (message.path("content")
                                            .asString()
                                            .contains(marker.asString()))
                                        markers.add(marker.asString());
                            }
                            if (!replayHash.isEmpty() && requests.size() == 1) {
                                assertThat(data.path("prefetch").asBoolean()).isTrue();
                                assertThat(visible.size())
                                        .isEqualTo(data.path("withheldMarkers").size());
                                var path =
                                        Path.of(
                                                "../docs/evidence/tool-choice/prefetch/candidates.jsonl");
                                var first =
                                        objectMapper
                                                .readTree(Files.readAllLines(path).getFirst())
                                                .at("/choices/0/content")
                                                .asString();
                                assertThat(InterviewRunStore.sha(first)).isEqualTo(replayHash);
                                entry.put("replayedActionSha256", replayHash);
                                return new ToolCallingChatClient.Response(
                                        objectMapper
                                                .createObjectNode()
                                                .put("role", "assistant")
                                                .put("content", first),
                                        "stop",
                                        ModelUsage.unknown(ModelUsage.Status.MISSING));
                            }
                            if (!replayHash.isEmpty() && requests.size() == 2) {
                                String feedback =
                                        request.messages().getLast().path("content").asString();
                                String expected =
                                        InterviewReviewRejected.duplicateDimension(
                                                        cn.edu.whu.zhizhida.evaluation.api
                                                                .DetailedAssessment.Dimension
                                                                .TECHNICAL_CORRECTNESS,
                                                        0,
                                                        1)
                                                .repairFeedback();
                                assertThat(feedback).contains(expected);
                                assertThat(request.toolsAllowed()).isFalse();
                                entry.set("duplicateFeedback", objectMapper.readTree(expected));
                            }
                            return invocation.callRealMethod();
                        })
                .when(client)
                .complete(any());
        for (var branch : data.path("cases")) {
            requests.removeAll();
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
                                                    "interviewer",
                                                    data.path("question").asString())))
                            .withAgent(agent);
            sessions.save(owner, session);
            var row = play(session, branch, requests);
            Files.writeString(
                    dir.resolve("turns.jsonl"),
                    row + "\n",
                    StandardOpenOption.CREATE,
                    StandardOpenOption.APPEND);
        }
    }

    private KnowledgeSnapshot upload(JsonNode data) throws Exception {
        String text = data.path("text").asString();
        var response =
                performPost(
                        "/api/knowledge/documents",
                        Map.of("title", data.path("title").asString(), "content", text),
                        token);
        assertThat(response.getResponse().getStatus()).isEqualTo(200);
        var doc = objectMapper.valueToTree(dataMap(response));
        assertThat(doc.path("content").asString()).isEqualTo(text);
        assertThat(doc.path("chunks").size()).isEqualTo(2);
        var initial = doc.path("chunks").path(0);
        assertThat(initial.path("content").asString())
                .contains(data.path("initialMarker").asString());
        for (var marker : data.path("withheldMarkers")) {
            assertThat(initial.path("content").asString()).doesNotContain(marker.asString());
            assertThat(doc.path("chunks").path(1).path("content").asString())
                    .contains(marker.asString());
        }
        var excerpt =
                new KnowledgeSnapshot.Excerpt(
                        initial.path("id").asString(),
                        initial.path("heading").asString(),
                        initial.path("startLine").asInt(),
                        initial.path("endLine").asInt(),
                        initial.path("content").asString());
        return new KnowledgeSnapshot(
                doc.path("id").asString(),
                doc.path("title").asString(),
                doc.path("sourceName").asString(),
                doc.path("version").asInt(),
                InterviewRunStore.sha(text),
                text,
                data.path("prefetch").asBoolean() ? List.of() : List.of(excerpt));
    }

    private ObjectNode play(InterviewSession session, JsonNode branch, ArrayNode requests)
            throws Exception {
        var answer =
                new InterviewRun.Answer(
                        UUID.randomUUID().toString(), 1, branch.path("answer").asString());
        var input = objectMapper.createObjectNode();
        input.set("answer", objectMapper.valueToTree(answer));
        input.put("sessionHash", InterviewRunStore.sha(objectMapper.writeValueAsString(session)));
        long start = System.nanoTime();
        var run =
                store.accept(
                        owner,
                        "ANSWER",
                        answer.requestId(),
                        InterviewRunStore.sha(input.toString()),
                        session.sessionId(),
                        1,
                        () ->
                                new InterviewRunStore.Fixed(
                                        session.sessionId(),
                                        input.toString(),
                                        model.configuration(),
                                        "TOOL"));
        while (!run.terminal() && System.nanoTime() - start < 95_000_000_000L) {
            var claim = store.claim(run);
            if (claim == null) Thread.sleep(100);
            else worker.execute(claim);
            run = store.get(owner, run.id());
        }
        assertThat(run.route()).isEqualTo("TOOL");
        var out =
                objectMapper
                        .createObjectNode()
                        .put("case", branch.path("id").asString())
                        .put("runId", run.id())
                        .put("route", run.route())
                        .put("status", run.status())
                        .put("error", run.error())
                        .put("elapsedMs", (System.nanoTime() - start) / 1_000_000)
                        .put("repairs", run.repairs());
        out.set("requests", requests);
        out.set(
                "attempts",
                objectMapper.valueToTree(
                        jdbc.queryForList(
                                "SELECT attempt_id,status,error_code,elapsed_ms FROM interview_model_attempts"
                                        + " WHERE run_id=? ORDER BY ordinal",
                                run.id())));
        var receipts = out.putArray("receipts");
        for (var row :
                jdbc.queryForList(
                        "SELECT tool_call_id,tool_name,args_json,execution_kind,result_json"
                                + " FROM interview_tool_receipts WHERE run_id=? ORDER BY id",
                        run.id())) {
            var receipt =
                    receipts.addObject()
                            .put("callId", row.get("tool_call_id").toString())
                            .put("tool", row.get("tool_name").toString())
                            .put("execution", row.get("execution_kind").toString());
            receipt.set("args", objectMapper.readTree(row.get("args_json").toString()));
            receipt.set("result", objectMapper.readTree(row.get("result_json").toString()));
        }
        if (run.checkpoint() != null) {
            var cp = objectMapper.readTree(run.checkpoint());
            out.put("prefetchReserved", cp.path("fixedReserved").asBoolean())
                    .put("actionRepaired", cp.path("actionRepaired").asBoolean())
                    .put("finalRepaired", cp.path("repaired").asBoolean());
            if (cp.has("evidenceDirectory")) out.set("directory", cp.path("evidenceDirectory"));
            if (cp.has("approvedClaims")) out.set("approvedClaims", cp.path("approvedClaims"));
            if (cp.has("evidenceReview")) out.set("checks", cp.path("evidenceReview"));
            if (cp.has("evidenceDirectory"))
                out.set(
                        "checkedRules",
                        InterviewClaimBinding.checkedRules(cp.path("evidenceHistory")));
            var history = cp.path("evidenceHistory");
            out.put("acceptedActions", history.size());
            if (!history.isEmpty())
                out.put(
                        "lastAcceptedAction",
                        history.get(history.size() - 1).path("action").asString());
        }
        var response = performGet("/api/interviews/sessions/" + session.sessionId(), token);
        assertThat(response.getResponse().getStatus()).isEqualTo(200);
        var persisted = objectMapper.valueToTree(dataMap(response));
        out.put("committedTurn", persisted.path("turnCount").asInt());
        if (run.status().equals("SUCCEEDED")) {
            var turns = persisted.path("turns");
            var next = turns.path(turns.size() - 1);
            assertThat(persisted.path("turnCount").asInt()).isEqualTo(2);
            assertThat(next.path("speaker").asString()).isEqualTo("interviewer");
            out.put("nextQuestion", next.path("content").asString());
            out.put("feedback", turns.path(turns.size() - 2).path("content").asString());
        }
        return out;
    }
}
