package cn.edu.whu.zhizhida.interview;

import static org.assertj.core.api.Assertions.*;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.*;

import cn.edu.whu.zhizhida.ai.api.*;
import cn.edu.whu.zhizhida.interview.api.*;
import cn.edu.whu.zhizhida.interview.domain.*;
import java.util.*;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.*;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ObjectNode;

@SpringBootTest(
        webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT,
        properties = {
            "interview.runs.worker-enabled=false",
            "ai.provider=deepseek",
            // 修订和旁路复核夹具沿用旧版 sourceId 与原文偏移。
            "interview.runs.claim-binding-enabled=false",
            "interview.shadow-review.enabled=true",
            "interview.shadow-review.policy=V3_FOCUS",
            "interview.runs.decision-protocol=phased-v2",
            "interview.runs.loop-policy=A1"
        })
class InterviewEvidenceRevisionIT extends InterviewRunScenario {
    @MockitoBean ToolCallingChatClient client;
    @Autowired InterviewSessionRepository sessions;
    @Autowired InterviewStateMachine machine;
    @Autowired cn.edu.whu.zhizhida.interview.execution.InterviewShadowReviews shadow;
    @Autowired org.springframework.jdbc.core.JdbcTemplate shadowJdbc;
    private static final String ANSWER = "我用唯一约束保存请求号，并把业务写入放在同一事务中。";

    @BeforeEach
    void provider() {
        when(client.configuration())
                .thenReturn(new ToolCallingChatClient.Config("revision-fixture", "disabled", "v1"));
    }

    private InterviewSession session() throws Exception {
        var saved =
                performPost(
                        "/api/knowledge/documents",
                        Map.of(
                                "title",
                                "事务幂等测试资料",
                                "content",
                                "# 事务提交\n"
                                        + "请求号与业务结果在同一数据库事务中提交；提交失败应回滚。\n\n"
                                        + "# 重放测试\n"
                                        + "重放相同请求号应返回首次结果，用故障注入核对重复执行没有副作用。"),
                        token);
        assertThat(saved.getResponse().getStatus()).isEqualTo(200);
        var document = objectMapper.valueToTree(dataMap(saved));
        var excerpts = new ArrayList<KnowledgeSnapshot.Excerpt>();
        for (var chunk : document.path("chunks"))
            excerpts.add(
                    new KnowledgeSnapshot.Excerpt(
                            chunk.path("id").asString(),
                            chunk.path("heading").asString(),
                            chunk.path("startLine").asInt(),
                            chunk.path("endLine").asInt(),
                            chunk.path("content").asString()));
        var doc =
                new KnowledgeSnapshot(
                        document.path("id").asString(),
                        document.path("title").asString(),
                        "fixture",
                        document.path("version").asInt(),
                        cn.edu.whu.zhizhida.common.Sha256.hex(document.path("content").asString()),
                        document.path("content").asString(),
                        excerpts);
        var training =
                new InterviewTraining(InterviewTraining.Topic.DATABASE, null, null, List.of(doc));
        var policy = new InterviewAgentPolicy();
        var agent =
                policy.trainingPlan(
                        training,
                        new InterviewPlanningContext("数据库事务", List.of(), List.of(), List.of(), ""),
                        "model",
                        List.of(),
                        null);
        var session =
                new InterviewSession(
                                UUID.randomUUID().toString(),
                                "Java",
                                null,
                                "",
                                null,
                                null,
                                "",
                                InterviewMode.BACKEND_BASICS,
                                3,
                                null,
                                InterviewState.WAITING_ANSWER,
                                1,
                                List.of(
                                        new InterviewSession.InterviewTurn(
                                                "interviewer", "数据库事务如何保证请求幂等？")))
                        .withAgent(agent);
        sessions.save(owner, session);
        return session;
    }

    private ToolCallingChatClient.Response response(JsonNode output) {
        return new ToolCallingChatClient.Response(
                objectMapper
                        .createObjectNode()
                        .put("role", "assistant")
                        .put("content", output.toString()),
                "stop",
                new ModelUsage(ModelUsage.Status.REPORTED, 20L, 10L, 30L));
    }

    private ToolCallingChatClient.Response search(String id, String query) {
        var message = objectMapper.createObjectNode().put("role", "assistant").putNull("content");
        message.putArray("tool_calls")
                .addObject()
                .put("id", id)
                .put("type", "function")
                .putObject("function")
                .put("name", "search_knowledge")
                .put(
                        "arguments",
                        objectMapper.writeValueAsString(Map.of("query", query, "topK", 1)));
        return new ToolCallingChatClient.Response(
                message, "tool_calls", ModelUsage.unknown(ModelUsage.Status.MISSING));
    }

    private ObjectNode check(String action, String status, List<Map<String, String>> evidence) {
        var node =
                objectMapper
                        .createObjectNode()
                        .put("version", "phased-v2")
                        .put("phase", "ACTION")
                        .put("action", action)
                        .put("reason", "核对事务与重复执行的边界");
        var check =
                node.putArray("checks")
                        .addObject()
                        .put("dimension", "TECHNICAL_CORRECTNESS")
                        .put("claim", "同一事务能保证重放没有重复副作用")
                        .put("status", status)
                        .put(
                                "nextAction",
                                action.equals("REVISE") ? "改查重放测试与故障注入证据" : "保留本次检查的适用范围");
        check.set("evidence", objectMapper.valueToTree(evidence));
        return node;
    }

    private ObjectNode finalOutput(InterviewSession session) {
        var pending =
                (InterviewTransitions.PendingAnswer)
                        new InterviewTransitions().answer(session, ANSWER, "fixture-answer", 1);
        var mock = new MockInterviewAiService(objectMapper);
        var result =
                mock.generateReview(
                        session.targetRole(),
                        machine.runContext(session, pending, List.of()),
                        pending.turns(),
                        1,
                        false);
        return objectMapper
                .createObjectNode()
                .put("version", "phased-v2")
                .put("phase", "FINAL")
                .set("result", result);
    }

    private static final String OBSERVATION = "候选人自述将请求号与业务写入放在同一事务中。";

    private String submitObservedAnswer(InterviewSession session) throws Exception {
        var action =
                check(
                        "COMPLETE",
                        "SUPPORTED",
                        List.of(Map.of("sourceId", "answer-1", "quote", ANSWER)));
        ((ObjectNode) action.path("checks").get(0))
                .put("dimension", "CAUSAL_EXPLANATION")
                .put("claim", OBSERVATION);
        var result = finalOutput(session);
        for (var node : result.at("/result/assessment/detail/items")) {
            if ("CAUSAL_EXPLANATION".equals(node.path("dimension").asString())) {
                var item = (ObjectNode) node;
                item.put("status", "OBSERVED")
                        .put("claimStatus", "SUPPORTED")
                        .put("claimText", OBSERVATION);
                item.putArray("citations")
                        .addObject()
                        .put("sourceKey", "answer")
                        .put("relation", "SELF_REPORT")
                        .put("offsetStart", 0)
                        .put("offsetEnd", ANSWER.length())
                        .put("quote", ANSWER);
            }
        }
        when(client.complete(any())).thenReturn(response(action), response(result));
        String id = acceptAnswer(session.sessionId(), "shadow-answer", 1, ANSWER);
        runSuccessfully(id);
        assertThat(shadow.forSession(owner, session.sessionId()))
                .singleElement()
                .satisfies(
                        v -> {
                            assertThat(v.runId()).isEqualTo(id);
                            assertThat(v.status()).isEqualTo("PENDING");
                            assertThat(v.policyVersion()).isEqualTo("interview-shadow-v3-focus");
                            assertThat(v.claim()).isEqualTo(OBSERVATION);
                        });
        return id;
    }

    @Test
    void policyChangeRejectsQueuedReviewBeforeDispatch() throws Exception {
        var session = session();
        String id = submitObservedAnswer(session);
        shadowJdbc.update(
                "UPDATE interview_shadow_reviews SET policy_version=? WHERE run_id=?",
                "interview-shadow-v2",
                id);
        clearInvocations(client);
        shadow.processNext();
        verify(client, never()).complete(any());
        var review = shadow.forSession(owner, session.sessionId()).getFirst();
        assertThat(review.failure()).isEqualTo("CONFIG_CHANGED");
        assertThat(review.verdict()).isNull();
    }

    @Test
    void reviewsAnActualCommittedTurnOnceAndExposesOnlyTheOwnersShadowOpinion() throws Exception {
        var session = session();
        String id = submitObservedAnswer(session);
        var committed = sessions.findById(owner, session.sessionId()).orElseThrow();
        clearInvocations(client);
        doAnswer(
                        call -> {
                            ToolCallingChatClient.Request request = call.getArgument(0);
                            assertThat(request.attemptId()).isEqualTo("shadow-" + id);
                            assertThat(request.toolsAllowed()).isFalse();
                            assertThat(request.messages()).hasSize(2);
                            assertThat(request.messages().getFirst().path("content").asString())
                                    .contains("先甲再乙", "甲的 X 和乙的 Y", "能直接排除主张");
                            var input =
                                    objectMapper.readTree(
                                            request.messages()
                                                    .getLast()
                                                    .path("content")
                                                    .asString());
                            assertThat(input.path("claim").asString()).isEqualTo(OBSERVATION);
                            var verdict =
                                    objectMapper
                                            .createObjectNode()
                                            .put("status", "SUPPORTED")
                                            .put("reason", "原文明确记录了候选人描述的事务边界。");
                            verdict.putArray("citations")
                                    .addObject()
                                    .put("sourceId", input.at("/sources/0/sourceId").asString())
                                    .put("quote", ANSWER);
                            return response(verdict);
                        })
                .when(client)
                .complete(any());
        shadow.processNext();
        shadow.processNext();
        verify(client, times(1)).complete(any());
        assertThat(sessions.findById(owner, session.sessionId()).orElseThrow())
                .isEqualTo(committed);
        var path = "/api/interviews/sessions/" + session.sessionId() + "/shadow-reviews";
        var read = performGet(path, token);
        assertThat(read.getResponse().getStatus()).isEqualTo(200);
        var view =
                objectMapper
                        .readTree(
                                read.getResponse()
                                        .getContentAsString(
                                                java.nio.charset.StandardCharsets.UTF_8))
                        .at("/data/0");
        assertThat(view.path("status").asString()).isEqualTo("REVIEWED");
        assertThat("即时反馈：" + view.path("submittedFeedback").asString())
                .isEqualTo(
                        committed.turns().stream()
                                .filter(
                                        turn ->
                                                "system".equals(turn.speaker())
                                                        && turn.content().startsWith("即时反馈："))
                                .findFirst()
                                .orElseThrow()
                                .content());
        assertThat(view.at("/verdict/citations/0/quote").asString()).isEqualTo(ANSWER);
        assertThat(view.path("totalTokens").asLong()).isEqualTo(30);
        assertThat(performGet(path, account("另一账号")).getResponse().getStatus()).isEqualTo(404);
        var docId = session.agent().training().knowledge().getFirst().id();
        assertThat(
                        performDelete("/api/knowledge/documents/" + docId, token)
                                .getResponse()
                                .getStatus())
                .isBetween(200, 299);
        var redacted = shadow.forSession(owner, session.sessionId()).getFirst();
        assertThat(redacted.failure()).isEqualTo("SOURCE_REVOKED");
        assertThat(redacted.claim()).isNull();
        assertThat(redacted.submittedFeedback()).isNull();
        assertThat(redacted.verdict()).isNull();
    }

    @Test
    void inventedCitationKeepsReportedCostAndLeavesFeedbackAsSubmitted() throws Exception {
        var session = session();
        submitObservedAnswer(session);
        var committed = sessions.findById(owner, session.sessionId()).orElseThrow();
        var invalid =
                objectMapper
                        .createObjectNode()
                        .put("status", "CONTRADICTED")
                        .put("reason", "另一份资料提供了相反的执行顺序。");
        invalid.putArray("citations")
                .addObject()
                .put("sourceId", "not-in-the-window")
                .put("quote", "另一个版本");
        when(client.complete(any())).thenReturn(response(invalid));
        shadow.processNext();
        var view = shadow.forSession(owner, session.sessionId()).getFirst();
        assertThat(view.failure()).isEqualTo("INVALID_VERDICT");
        assertThat(view.verdict()).isNull();
        assertThat(view.totalTokens()).isEqualTo(30L);
        assertThat(sessions.findById(owner, session.sessionId()).orElseThrow())
                .isEqualTo(committed);
    }

    @Test
    void formalSessionWithholdsPendingAndCompletedOpinionsUntilFinished() throws Exception {
        var session = session();
        submitObservedAnswer(session);
        var formal =
                sessions.findById(owner, session.sessionId())
                        .orElseThrow()
                        .withExperience(
                                new InterviewExperience(
                                        InterviewExperience.Format.FORMAL, null, null));
        sessions.save(owner, formal);
        assertThat(shadow.forSession(owner, session.sessionId())).isEmpty();
        var opinion =
                objectMapper
                        .createObjectNode()
                        .put("status", "INSUFFICIENT")
                        .put("reason", "需要实际提交记录。");
        opinion.putArray("citations");
        when(client.complete(any())).thenReturn(response(opinion));
        shadow.processNext();
        assertThat(shadow.forSession(owner, session.sessionId())).isEmpty();
        shadowJdbc.update(
                "UPDATE interview_sessions SET state='FINISHED' WHERE user_id=? AND session_id=?",
                owner,
                session.sessionId());
        assertThat(shadow.forSession(owner, session.sessionId()))
                .singleElement()
                .satisfies(row -> assertThat(row.verdict().status()).isEqualTo("INSUFFICIENT"));
    }

    @Test
    void revocationDuringCallDiscardsResponseAndKeepsUsage() throws Exception {
        var session = session();
        String id = submitObservedAnswer(session);
        var doc = session.agent().training().knowledge().getFirst().id();
        doAnswer(
                        call -> {
                            assertThat(
                                            performDelete("/api/knowledge/documents/" + doc, token)
                                                    .getResponse()
                                                    .getStatus())
                                    .isBetween(200, 299);
                            var opinion =
                                    objectMapper
                                            .createObjectNode()
                                            .put("status", "INSUFFICIENT")
                                            .put("reason", "仅有候选人的自述。");
                            opinion.putArray("citations");
                            return response(opinion);
                        })
                .when(client)
                .complete(any());
        shadow.processNext();
        var row =
                shadowJdbc.queryForMap(
                        "SELECT failure_code, verdict_json, total_tokens FROM"
                                + " interview_shadow_reviews WHERE run_id=?",
                        id);
        assertThat(row.get("failure_code")).isEqualTo("SOURCE_REVOKED");
        assertThat(row.get("verdict_json")).isNull();
        assertThat(row.get("total_tokens")).isEqualTo(30L);
    }

    @Test
    void interruptedShadowSendRemainsUnknownAndIsNotDispatchedAgain() throws Exception {
        var session = session();
        String id = submitObservedAnswer(session);
        shadowJdbc.update(
                "UPDATE interview_shadow_reviews SET"
                        + " status='SENDING',usage_status='UNKNOWN',started_at=TIMESTAMPADD(MINUTE,-4,NOW())"
                        + " WHERE run_id=?",
                id);
        clearInvocations(client);
        shadow.processNext();
        verify(client, never()).complete(any());
        var opinion = shadow.forSession(owner, session.sessionId()).getFirst();
        assertThat(opinion.failure()).isEqualTo("SEND_UNCONFIRMED");
        assertThat(opinion.usageStatus()).isEqualTo("UNKNOWN");
        assertThat(opinion.totalTokens()).isNull();
    }

    @Test
    void revokedInputAfterEnqueueNeverReachesTheShadowModel() throws Exception {
        var session = session();
        String id = submitObservedAnswer(session);
        var docId = session.agent().training().knowledge().getFirst().id();
        assertThat(
                        performDelete("/api/knowledge/documents/" + docId, token)
                                .getResponse()
                                .getStatus())
                .isBetween(200, 299);
        clearInvocations(client);
        shadow.processNext();
        verify(client, never()).complete(any());
        assertThat(
                        shadowJdbc.queryForObject(
                                "SELECT failure_code FROM interview_shadow_reviews WHERE run_id=?",
                                String.class,
                                id))
                .isEqualTo("SOURCE_REVOKED");
    }

    @Test
    void revisesTheSearchAndPersistsTheUpdatedEvidenceBeforeFinalGeneration() throws Exception {
        var session = session();
        var calls = new AtomicInteger();
        var result = finalOutput(session);
        when(client.complete(any()))
                .thenAnswer(
                        inv -> {
                            ToolCallingChatClient.Request request = inv.getArgument(0);
                            return switch (calls.incrementAndGet()) {
                                case 1 -> search("first-query", "事务提交");
                                case 2 -> response(check("REVISE", "INSUFFICIENT", List.of()));
                                case 3 -> {
                                    assertThat(request.toolsAllowed()).isTrue();
                                    assertThat(request.messages().toString())
                                            .contains("改查重放测试", "原生 tool_calls", "ACTION COMPLETE");
                                    yield search("revised-query", "重放测试 故障注入");
                                }
                                case 4 -> {
                                    var receipt =
                                            request.messages().stream()
                                                    .filter(
                                                            m ->
                                                                    "revised-query"
                                                                            .equals(
                                                                                    m.path(
                                                                                                    "tool_call_id")
                                                                                            .asString()))
                                                    .findFirst()
                                                    .orElseThrow();
                                    var reference =
                                            objectMapper
                                                    .readTree(receipt.path("content").asString())
                                                    .path("references")
                                                    .get(0);
                                    var excerpt = reference.path("excerpts").get(0);
                                    yield response(
                                            check(
                                                    "COMPLETE",
                                                    "SUPPORTED",
                                                    List.of(
                                                            Map.of(
                                                                    "sourceId",
                                                                    "knowledge/"
                                                                            + reference
                                                                                    .path("id")
                                                                                    .asString()
                                                                            + "/"
                                                                            + excerpt.path(
                                                                                            "chunkId")
                                                                                    .asString(),
                                                                    "quote",
                                                                    excerpt.path("content")
                                                                            .asString()))));
                                }
                                default -> {
                                    assertThat(request.toolsAllowed()).isFalse();
                                    assertThat(request.messages().toString())
                                            .contains("SUPPORTED", "重放测试");
                                    yield response(result);
                                }
                            };
                        });
        String id = acceptAnswer(session.sessionId(), "revised-answer", 1, ANSWER);
        runSuccessfully(id);
        var row = store.get(owner, id);
        assertThat(row.attempts()).isEqualTo(5);
        assertThat(row.tools()).isEqualTo(2);
        var cp = objectMapper.readTree(row.checkpoint());
        assertThat(cp.path("evidenceHistory")).hasSize(2);
        assertThat(cp.path("evidenceHistory").get(0).path("action").asString()).isEqualTo("REVISE");
        assertThat(cp.path("evidenceReview").get(0).path("status").asString())
                .isEqualTo("SUPPORTED");
        assertThat(sessions.findById(owner, session.sessionId()).orElseThrow().turnCount())
                .isEqualTo(2);
        clearInvocations(client);
        assertThat(acceptAnswer(session.sessionId(), "revised-answer", 1, ANSWER)).isEqualTo(id);
        verifyNoInteractions(client);
    }

    @Test
    void finalCannotPromoteAnUnresolvedTechnicalClaimAndRepairKeepsTheCheck() throws Exception {
        var session = session();
        var valid = finalOutput(session);
        var unsupported = valid.deepCopy();
        for (var item :
                unsupported.path("result").path("assessment").path("detail").path("items")) {
            if (item.path("dimension").asString().equals("TECHNICAL_CORRECTNESS"))
                ((ObjectNode) item).put("status", "OBSERVED").put("claimStatus", "SUPPORTED");
        }
        when(client.complete(any()))
                .thenReturn(
                        response(check("COMPLETE", "INSUFFICIENT", List.of())),
                        response(unsupported),
                        response(valid));
        String id = acceptAnswer(session.sessionId(), "unresolved-answer", 1, ANSWER);
        runSuccessfully(id);
        assertThat(store.get(owner, id).attempts()).isEqualTo(3);
        assertThat(store.get(owner, id).repairs()).isEqualTo(1);
        var captured = org.mockito.ArgumentCaptor.forClass(ToolCallingChatClient.Request.class);
        verify(client, times(3)).complete(captured.capture());
        var repair = captured.getAllValues().getLast();
        assertThat(repair.toolsAllowed()).isFalse();
        assertThat(repair.messages().getLast().path("content").asString())
                .contains(
                        "\"path\":\"assessment\"",
                        "TECHNICAL_CORRECTNESS",
                        "NOT_OBSERVED",
                        "claimStatus=INSUFFICIENT",
                        "quotes",
                        "citations",
                        "majorCorrection=false");
        var check =
                objectMapper
                        .readTree(store.get(owner, id).checkpoint())
                        .path("evidenceReview")
                        .get(0);
        assertThat(check.path("status").asString()).isEqualTo("INSUFFICIENT");
        var detail =
                sessions.findById(owner, session.sessionId())
                        .orElseThrow()
                        .agent()
                        .evaluations()
                        .getFirst()
                        .assessment()
                        .detail();
        assertThat(detail.items())
                .filteredOn(i -> i.dimension().name().equals("TECHNICAL_CORRECTNESS"))
                .allSatisfy(i -> assertThat(i.claim().status().name()).isEqualTo("INSUFFICIENT"));
    }
}
