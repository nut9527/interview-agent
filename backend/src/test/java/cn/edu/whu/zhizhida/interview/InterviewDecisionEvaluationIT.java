package cn.edu.whu.zhizhida.interview;

import static org.assertj.core.api.Assertions.*;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.*;

import cn.edu.whu.zhizhida.IntegrationTestBase;
import cn.edu.whu.zhizhida.ai.api.*;
import cn.edu.whu.zhizhida.evaluation.api.*;
import cn.edu.whu.zhizhida.evaluation.api.AssessmentResult.*;
import cn.edu.whu.zhizhida.interview.api.*;
import cn.edu.whu.zhizhida.interview.api.InterviewAgentState.*;
import cn.edu.whu.zhizhida.interview.api.InterviewAiReply;
import cn.edu.whu.zhizhida.interview.api.InterviewSession.InterviewTurn;
import cn.edu.whu.zhizhida.interview.domain.InterviewAgentPolicy;
import cn.edu.whu.zhizhida.interview.domain.InterviewTransitions;
import cn.edu.whu.zhizhida.interview.execution.*;
import java.nio.file.*;
import java.util.*;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.*;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import tools.jackson.databind.JsonNode;

class InterviewDecisionEvaluationIT {
    private static List<Map<String, Object>> unresolvedTechnicalCheck() {
        return List.of(
                Map.of(
                        "dimension",
                        "TECHNICAL_CORRECTNESS",
                        "claim",
                        "技术结论仍待资料验证",
                        "status",
                        "INSUFFICIENT",
                        "evidence",
                        List.of(),
                        "nextAction",
                        "保留未知并向用户澄清"));
    }

    @SpringBootTest(
            webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT,
            properties = {
                "interview.runs.worker-enabled=false",
                "interview.agent.adaptive-routing-enabled=true",
                // 路由夹具按旧 ACTION 提示识别阶段，并回放未绑定主张的 FINAL。
                "interview.runs.claim-binding-enabled=false",
                "interview.runs.decision-protocol=phased-v2",
                "interview.runs.loop-policy=A1",
                "ai.provider=deepseek"
            })
    @Nested
    class AdaptiveRouting extends InterviewRunScenario {
        @MockitoBean ToolCallingChatClient client;
        @Autowired InterviewSessionRepository sessions;
        @Autowired JdbcTemplate jdbc;
        String answer = "我负责接口设计，协作交付的边界还需要核实。";

        @BeforeEach
        void setup() throws Exception {
            when(client.configuration())
                    .thenReturn(
                            new ToolCallingChatClient.Config(
                                    "adaptive-fixture", "enabled", "fixture-v1"));
        }

        ToolCallingChatClient.Response output(Object payload) {
            return new ToolCallingChatClient.Response(
                    objectMapper
                            .createObjectNode()
                            .put("role", "assistant")
                            .put("content", objectMapper.writeValueAsString(payload)),
                    "stop",
                    new ModelUsage(ModelUsage.Status.REPORTED, 50L, 30L, 80L));
        }

        ToolCallingChatClient.Response response(
                ToolCallingChatClient.Request request, Object finalResult) {
            boolean action =
                    request.messages()
                            .getFirst()
                            .path("content")
                            .asString()
                            .startsWith(InterviewDecisionContract.ACTION_PROMPT);
            return output(
                    action
                            ? Map.of(
                                    "version",
                                    "phased-v2",
                                    "phase",
                                    "ACTION",
                                    "action",
                                    "COMPLETE",
                                    "reason",
                                    "已有资料足够",
                                    "checks",
                                    unresolvedTechnicalCheck())
                            : Map.of(
                                    "version",
                                    "phased-v2",
                                    "phase",
                                    "FINAL",
                                    "result",
                                    finalResult));
        }

        String opened(String format) throws Exception {
            doAnswer(
                            inv ->
                                    response(
                                            inv.getArgument(0),
                                            Map.of(
                                                    "question",
                                                    "请介绍你负责的一次接口设计经历？",
                                                    "questionCompetencyId",
                                                    "experience")))
                    .when(client)
                    .complete(any());
            var r =
                    performPost(
                            "/api/interviews/start-commands",
                            Map.of(
                                    "requestId",
                                    UUID.randomUUID().toString(),
                                    "configuration",
                                    Map.of(
                                            "targetRole",
                                            "Java 后端",
                                            "totalRounds",
                                            6,
                                            "experienceMode",
                                            format)),
                            token);
            assertThat(r.getResponse().getStatus()).isEqualTo(202);
            String id = (String) dataMap(r).get("runId");
            runSuccessfully(id);
            return store.get(owner, id).sessionId();
        }

        InterviewAiReply review(String target, String question) {
            return new InterviewAiReply(
                    "职责已说明，仍需补充验证。",
                    question,
                    "",
                    new Decision(
                            Level.PARTIAL,
                            "我负责接口设计",
                            "边界尚待核对",
                            Action.ADVANCE,
                            target,
                            "本轮提到了协作边界，因此调整下一项考察",
                            "补充实际依据",
                            Probe.OPENING,
                            "核对个人职责边界",
                            target,
                            new InterviewPlanning.Focus(
                                    InterviewPlanning.Dimension.RESPONSIBILITY,
                                    InterviewPlanning.Scenario.CURRENT,
                                    "核对" + target + "中的个人职责边界",
                                    "实际行动及交接记录")));
        }

        @Test
        void
                modelSelectedNonAdjacentTargetCommitsWithAnswerAndReplaysWithoutAnotherAttemptOrQuotaCharge()
                        throws Exception {
            String session = opened("TEACHING");
            var initial = sessions.findById(owner, session).orElseThrow();
            assertThat(initial.agent().version()).isEqualTo(InterviewAgentPolicy.ADAPTIVE_VERSION);
            String chosen = initial.agent().plan().getLast().id();
            doAnswer(
                            inv -> {
                                ToolCallingChatClient.Request request = inv.getArgument(0);
                                assertThat(request.messages().toString())
                                        .contains("eligibleNext", "adaptive-v1");
                                return response(
                                        request, review(chosen, "请说明你在目标交付中怎样核对个人职责和交接边界？"));
                            })
                    .when(client)
                    .complete(any());
            String id = acceptAnswer(session, "adaptive-answer-1", 1, answer);
            runSuccessfully(id);
            var first = sessions.findById(owner, session).orElseThrow();
            assertThat(first.agent().activeCompetencyId()).isEqualTo(chosen);
            assertThat(first.agent().plan()).isEqualTo(initial.agent().plan());
            assertThat(first.agent().evaluations().getFirst().competencyId())
                    .isEqualTo("experience");
            var revision = first.agent().planningRevisions().getFirst();
            assertThat(revision.candidates().getFirst().intent().competencyId()).isEqualTo(chosen);
            assertThat(revision.candidates().getFirst().gap().sourceId())
                    .isEqualTo(session + ":answer:1");
            assertThat(store.get(owner, id).attempts()).isEqualTo(2);
            clearInvocations(client);
            assertThat(acceptAnswer(session, "adaptive-answer-1", 1, answer)).isEqualTo(id);
            verifyNoInteractions(client);
            assertThat(
                            jdbc.queryForObject(
                                    "SELECT used_units FROM request_quotas WHERE scope_key=?",
                                    Integer.class,
                                    InterviewRunStore.sha("ai-day:" + owner)))
                    .isEqualTo(5);
            assertThat(objectMapper.writeValueAsString(store.events(owner, id, 0)))
                    .doesNotContain(answer, "本轮提到了协作");
            assertThat(
                            dataMap(performGet("/api/interviews/sessions/" + session, token))
                                    .get("agent"))
                    .isNotNull();
        }

        @Test
        void invalidTargetRepairsWithinTheSameRunAndRepeatedInvalidTargetDoesNotAdvance()
                throws Exception {
            String session = opened("TEACHING");
            var initial = sessions.findById(owner, session).orElseThrow();
            String target = initial.agent().plan().getLast().id();
            var calls = new AtomicInteger();
            doAnswer(
                            inv -> {
                                ToolCallingChatClient.Request req = inv.getArgument(0);
                                boolean action =
                                        req.messages()
                                                .getFirst()
                                                .path("content")
                                                .asString()
                                                .startsWith(
                                                        InterviewDecisionContract.ACTION_PROMPT);
                                return response(
                                        req,
                                        review(
                                                action || calls.incrementAndGet() == 1
                                                        ? "outside-scope"
                                                        : target,
                                                "请说明你实际验证目标交付职责边界时采用了什么证据？"));
                            })
                    .when(client)
                    .complete(any());
            String id = acceptAnswer(session, "repair-target-1", 1, answer);
            runSuccessfully(id);
            assertThat(store.get(owner, id).attempts()).isEqualTo(3);
            assertThat(sessions.findById(owner, session).orElseThrow().agent().activeCompetencyId())
                    .isEqualTo(target);
            doAnswer(inv -> response(inv.getArgument(0), review("experience", "能否回到最初的岗位经历？")))
                    .when(client)
                    .complete(any());
            String invalid = acceptAnswer(session, "invalid-target-2", 2, answer);
            run(invalid);
            assertThat(store.get(owner, invalid).status()).isEqualTo("FAILED");
            assertThat(store.get(owner, invalid).attempts()).isEqualTo(3);
            assertThat(sessions.findById(owner, session).orElseThrow().turnCount()).isEqualTo(2);
            assertThat(sessions.findById(owner, session).orElseThrow().agent().evaluations())
                    .hasSize(1);
        }

        @Test
        void savedFinalResponseResumesWithoutCallingModelAndCancelLeavesNoDecision()
                throws Exception {
            String session = opened("TEACHING");
            var initial = sessions.findById(owner, session).orElseThrow();
            String chosen = initial.agent().plan().getLast().id();
            String id = acceptAnswer(session, "saved-target-1", 1, answer);
            var claim = store.claim(store.get(owner, id));
            var cp =
                    objectMapper
                            .createObjectNode()
                            .put("stage", "MODEL")
                            .put("outputPhase", "FINAL")
                            .put("repaired", false)
                            .put("actionRepaired", false);
            cp.putArray("sources");
            cp.putArray("messages").addObject().put("role", "system").put("content", "fixture");
            store.checkpoint(claim, cp.toString(), "MODEL", null, null);
            String attempt = store.reserveModelAttempt(claim, prepared("saved-final")).id();
            cp.set(
                    "response",
                    output(
                                    Map.of(
                                            "version",
                                            "phased-v2",
                                            "phase",
                                            "FINAL",
                                            "result",
                                            review(chosen, "请说明目标交付中你核对职责边界的实际依据？")))
                            .message());
            cp.withArray("messages").add(cp.path("response"));
            cp.put("stage", "VALIDATE");
            store.response(claim, attempt, "{}", "{}", 1, cp.toString(), "VALIDATE");
            clearInvocations(client);
            worker.execute(claim);
            verify(client, never()).complete(any());
            assertThat(store.get(owner, id).status()).isEqualTo("SUCCEEDED");
            var first = sessions.findById(owner, session).orElseThrow();
            assertThat(first.agent().activeCompetencyId()).isEqualTo(chosen);
            String cancelled = acceptAnswer(session, "cancel-target-2", 2, answer);
            var cancelClaim = store.claim(store.get(owner, cancelled));
            store.cancel(owner, cancelled);
            worker.execute(cancelClaim);
            assertThat(sessions.findById(owner, session).orElseThrow().agent())
                    .isEqualTo(first.agent());
        }

        @Test
        void formalSessionsRetainFixedOrderAndRejectTheSameReorder() throws Exception {
            String session = opened("FORMAL");
            var initial = sessions.findById(owner, session).orElseThrow();
            assertThat(initial.agent().version()).isEqualTo("interview-agent-v3");
            doAnswer(
                            inv ->
                                    response(
                                            inv.getArgument(0),
                                            review(
                                                    initial.agent().plan().getLast().id(),
                                                    "请直接跳到最后一项能力？")))
                    .when(client)
                    .complete(any());
            String id = acceptAnswer(session, "formal-target-1", 1, answer);
            run(id);
            assertThat(store.get(owner, id).status()).isEqualTo("FAILED");
            assertThat(sessions.findById(owner, session).orElseThrow().agent().evaluations())
                    .isEmpty();
            assertThat(
                            dataMap(performGet("/api/interviews/sessions/" + session, token))
                                    .get("agent"))
                    .isNull();
        }

        @Test
        void reversedTrajectoryPreservesHistoricalChoiceAndCommandReplayReturnsCurrentSession()
                throws Exception {
            String session = opened("TEACHING");
            var initial = sessions.findById(owner, session).orElseThrow();
            var policy = new InterviewAgentPolicy();
            InterviewSession first = null;
            for (int round = 1; round <= 6; round++) {
                var current = sessions.findById(owner, session).orElseThrow();
                var route = policy.routing(current.agent(), round, 6);
                var action =
                        route.allowedActions().contains(Action.ADVANCE)
                                ? Action.ADVANCE
                                : route.allowedActions().contains(Action.FOLLOW_UP)
                                        ? Action.FOLLOW_UP
                                        : Action.FINISH;
                String target =
                        action == Action.ADVANCE
                                ? route.eligibleNext().getLast().id()
                                : route.current().id();
                var d =
                        new Decision(
                                Level.PARTIAL,
                                "我负责接口设计",
                                "待补充边界",
                                action,
                                target,
                                "根据当前观察选择下一项验证",
                                "补充证据",
                                action == Action.ADVANCE
                                        ? Probe.OPENING
                                        : action == Action.FOLLOW_UP
                                                ? route.allowedProbes().getFirst()
                                                : Probe.NONE,
                                "核对事实边界",
                                action == Action.FINISH ? "" : target,
                                new InterviewPlanning.Focus(
                                        InterviewPlanning.Dimension.RESPONSIBILITY,
                                        InterviewPlanning.Scenario.CURRENT,
                                        "核对第" + round + "项实际行动边界",
                                        "实际行动及验证记录"));
                var payload =
                        new InterviewAiReply(
                                "已说明行动，验证仍待补充。",
                                action == Action.FINISH
                                        ? ""
                                        : "针对能力" + target + "，请说明第" + round + "项实际行动有哪些可核对的边界？",
                                action == Action.FINISH ? "已覆盖计划范围，仍需逐项补充验证依据。" : "",
                                d);
                doAnswer(inv -> response(inv.getArgument(0), payload)).when(client).complete(any());
                runSuccessfully(acceptAnswer(session, "trajectory-answer-" + round, round, answer));
                if (round == 1) first = sessions.findById(owner, session).orElseThrow();
            }
            var completed = sessions.findById(owner, session).orElseThrow();
            assertThat(completed.state()).isEqualTo(InterviewState.FINISHED);
            assertThat(
                            completed.agent().evaluations().stream()
                                    .map(Evaluation::competencyId)
                                    .distinct())
                    .containsExactlyInAnyOrderElementsOf(
                            initial.agent().plan().stream().map(Competency::id).toList());
            assertThat(completed.agent().through(1)).isEqualTo(first.agent());
            clearInvocations(client);
            var replay =
                    dataMap(
                            answerInterview(
                                    session,
                                    Map.of(
                                            "requestId",
                                            "trajectory-answer-1",
                                            "expectedTurn",
                                            1,
                                            "answer",
                                            answer),
                                    token));
            assertThat(objectMapper.<tools.jackson.databind.JsonNode>valueToTree(replay))
                    .isEqualTo(
                            objectMapper.<tools.jackson.databind.JsonNode>valueToTree(
                                    completed.publicView()));
            verify(client, never()).complete(any());
            assertThat(sessions.findById(owner, session).orElseThrow()).isEqualTo(completed);
        }
    }

    @SpringBootTest(
            webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT,
            properties = {
                "interview.runs.worker-enabled=false",
                "ai.provider=deepseek",
                // 旧证据夹具使用 sourceId 和完整引文，覆盖偏移及冲突校验。
                "interview.runs.claim-binding-enabled=false"
            })
    @Nested
    class Evidence extends InterviewRunScenario {
        @MockitoBean ToolCallingChatClient client;
        @Autowired InterviewSessionRepository sessions;
        @Autowired InterviewStateMachine machine;
        static final String ANSWER = "我负责订单接口和异常回滚。\r\n因为重试可能重复写入，我选择请求号唯一约束，并验证冲突返回原结果😀。";

        @BeforeEach
        void setup() throws Exception {
            when(client.configuration())
                    .thenReturn(
                            new ToolCallingChatClient.Config(
                                    "controlled-assessment", "enabled", "fixture-v1"));
        }

        tools.jackson.databind.JsonNode data(org.springframework.test.web.servlet.MvcResult result)
                throws Exception {
            return objectMapper
                    .readTree(
                            result.getResponse()
                                    .getContentAsString(java.nio.charset.StandardCharsets.UTF_8))
                    .path("data");
        }

        ToolCallingChatClient.Response response(
                ToolCallingChatClient.Request request, Object payload, int round) {
            var result = objectMapper.valueToTree(payload);
            var envelope = objectMapper.createObjectNode().put("version", "phased-v2");
            if (request.messages()
                    .getFirst()
                    .path("content")
                    .asString()
                    .startsWith(InterviewDecisionContract.ACTION_PROMPT)) {
                envelope.put("phase", "ACTION").put("action", "COMPLETE").put("reason", "合成证据检查完成");
                var checks = envelope.putArray("checks");
                var assessment = result.path("assessment");
                for (var items :
                        List.of(
                                assessment.path("items"),
                                assessment.path("detail").path("items"))) {
                    for (var item : items) {
                        boolean correction = item.path("majorCorrection").asBoolean();
                        boolean grounded =
                                item.path("citations")
                                        .valueStream()
                                        .anyMatch(
                                                c ->
                                                        c.path("relation")
                                                                .asString()
                                                                .equals("COUNTEREVIDENCE"));
                        String status =
                                correction
                                        ? grounded ? "CONTRADICTED" : "INSUFFICIENT"
                                        : item.path("claimStatus").asString();
                        var check =
                                checks.addObject()
                                        .put("dimension", item.path("dimension").asString())
                                        .put("claim", item.path("claimText").asString())
                                        .put("status", status)
                                        .put("nextAction", "");
                        var evidence = check.putArray("evidence");
                        for (var quote : item.path("quotes"))
                            evidence.addObject()
                                    .put("sourceId", "answer-" + round)
                                    .put("quote", quote.path("quote").asString());
                        for (var citation : item.path("citations"))
                            evidence.addObject()
                                    .put(
                                            "sourceId",
                                            citation.path("sourceKey").asString().equals("answer")
                                                    ? "answer-" + round
                                                    : citation.path("sourceKey").asString())
                                    .put("quote", citation.path("quote").asString());
                    }
                }
            } else envelope.put("phase", "FINAL").set("result", result);
            return new ToolCallingChatClient.Response(
                    objectMapper
                            .createObjectNode()
                            .put("role", "assistant")
                            .put("content", envelope.toString()),
                    "stop",
                    ModelUsage.unknown(ModelUsage.Status.MISSING));
        }

        String opened(String format) throws Exception {
            doAnswer(
                            inv ->
                                    response(
                                            inv.getArgument(0),
                                            Map.of(
                                                    "question",
                                                    "请说明你在相关经历中承担的个人职责？",
                                                    "questionCompetencyId",
                                                    "experience"),
                                            0))
                    .when(client)
                    .complete(any());
            var accepted =
                    performPost(
                            "/api/interviews/start-commands",
                            Map.of(
                                    "requestId",
                                    UUID.randomUUID().toString(),
                                    "configuration",
                                    Map.of(
                                            "targetRole",
                                            "Java 后端",
                                            "totalRounds",
                                            3,
                                            "experienceMode",
                                            format)),
                            token);
            assertThat(accepted.getResponse().getStatus()).isEqualTo(202);
            var id = data(accepted).path("runId").asString();
            run(id);
            assertThat(store.get(owner, id).status()).isEqualTo("SUCCEEDED");
            return store.get(owner, id).sessionId();
        }

        AssessmentDraft draft(boolean valid) {
            int second = ANSWER.indexOf("因为");
            return new AssessmentDraft(
                    List.of(
                            new AssessmentDraft.Item(
                                    AssessmentResult.Dimension.RESPONSIBILITY,
                                    Observation.OBSERVED,
                                    "回答明确本人负责接口和回滚",
                                    ClaimStatus.SUPPORTED,
                                    "自述尚无独立实现记录",
                                    List.of(
                                            new AssessmentDraft.Quote(
                                                    valid ? 0 : 1, 13, ANSWER.substring(0, 13)))),
                            new AssessmentDraft.Item(
                                    AssessmentResult.Dimension.CAUSAL_EXPLANATION,
                                    Observation.OBSERVED,
                                    "回答解释重试风险与约束选择的关系",
                                    ClaimStatus.SUPPORTED,
                                    "方案正确性与实际验证仍需复核",
                                    List.of(
                                            new AssessmentDraft.Quote(
                                                    second,
                                                    ANSWER.length(),
                                                    ANSWER.substring(second))))));
        }

        String answer(String sid, String key, int round, boolean valid) throws Exception {
            return answer(sid, key, round, draft(valid));
        }

        String answer(String sid, String key, int round, AssessmentDraft assessment)
                throws Exception {
            var s = sessions.findById(owner, sid).orElseThrow();
            var pending =
                    (InterviewTransitions.PendingAnswer)
                            new InterviewTransitions().answer(s, ANSWER, key, round);
            var mock = new MockInterviewAiService(objectMapper);
            var reply =
                    new InterviewOutputCodec()
                            .parseReview(
                                    mock.generateReview(
                                            s.targetRole(),
                                            machine.runContext(s, pending, List.of()),
                                            pending.turns(),
                                            round,
                                            pending.finalRound()),
                                    machine.runContext(s, pending, List.of()),
                                    pending.finalRound(),
                                    pending.turns());
            doAnswer(
                            inv ->
                                    response(
                                            inv.getArgument(0),
                                            new InterviewAiReply(
                                                    reply.feedback(),
                                                    reply.nextQuestion(),
                                                    reply.finalSummary(),
                                                    reply.agentDecision(),
                                                    assessment),
                                            round))
                    .when(client)
                    .complete(any());
            var accepted =
                    performPost(
                            "/api/interviews/sessions/" + sid + "/answer-commands",
                            Map.of("requestId", key, "expectedTurn", round, "answer", ANSWER),
                            token);
            assertThat(accepted.getResponse().getStatus()).isEqualTo(202);
            String id = data(accepted).path("runId").asString();
            run(id);
            return id;
        }

        @Test
        void durableEvidenceSurvivesReplayAndFormalProjectionWithOwnerIsolation() throws Exception {
            var sid = opened("FORMAL");
            String first = null;
            for (int round = 1; round <= 3; round++) {
                var id = answer(sid, "evidence_round_" + round, round, true);
                assertThat(store.get(owner, id).status()).isEqualTo("SUCCEEDED");
                if (round == 1) first = id;
                var view = data(performGet("/api/interviews/sessions/" + sid, token));
                if (round < 3) assertThat(view.path("agent").isNull()).isTrue();
            }
            var saved = data(performGet("/api/interviews/sessions/" + sid, token));
            var assessment = saved.path("agent").path("evaluations").get(0).path("assessment");
            assertThat(assessment.path("items").size()).isEqualTo(2);
            assertThat(assessment.path("evidence").size()).isEqualTo(2);
            for (var e : assessment.path("evidence")) {
                assertThat(e.path("ownerId").asLong()).isEqualTo(owner);
                assertThat(e.path("sourceId").asString()).isEqualTo(sid + ":answer:1");
                assertThat(
                                ANSWER.substring(
                                        e.path("offsetStart").asInt(), e.path("offsetEnd").asInt()))
                        .isEqualTo(e.path("quote").asString());
            }
            var replay =
                    performPost(
                            "/api/interviews/sessions/" + sid + "/answer-commands",
                            Map.of(
                                    "requestId",
                                    "evidence_round_1",
                                    "expectedTurn",
                                    1,
                                    "answer",
                                    ANSWER),
                            token);
            assertThat(data(replay).path("runId").asString()).isEqualTo(first);
            assertThat(data(performGet("/api/interviews/sessions/" + sid, token))).isEqualTo(saved);
            String other = account("另一账号");
            assertThat(
                            performGet("/api/interviews/sessions/" + sid, other)
                                    .getResponse()
                                    .getStatus())
                    .isEqualTo(404);
            java.nio.file.Files.writeString(
                    java.nio.file.Path.of(
                            System.getProperty("zhizhida.build.directory", "target"),
                            "m0-assessment-session.json"),
                    saved.toPrettyString());
            assertThat(
                            performDelete("/api/interviews/sessions/" + sid, token)
                                    .getResponse()
                                    .getStatus())
                    .isEqualTo(200);
            assertThat(sessions.findById(owner, sid)).isEmpty();
        }

        @Test
        void wrongOffsetExhaustsOneRepairWithoutCommittingAnAnswer() throws Exception {
            String sid = opened("TEACHING");
            String run = answer(sid, "wrong_offset_001", 1, false);
            assertThat(store.get(owner, run).status()).isEqualTo("FAILED");
            assertThat(sessions.findById(owner, sid).orElseThrow().turns())
                    .noneMatch(t -> "user".equals(t.speaker()));
            verify(client, times(5)).complete(any()); // 开场两阶段、回答检查、最终结果和一次修正。
        }

        String openedKnowledge(String format) throws Exception {
            // 两个短段可被合并为同一片段。用两份独立快照明确提供支持与反证来源。
            var doc =
                    data(
                            performPost(
                                    "/api/knowledge/documents",
                                    Map.of(
                                            "title",
                                            "合成资料甲",
                                            "content",
                                            "数据库唯一约束冲突必须查询原请求结果，不能一律返回成功。"),
                                    token));
            var contrary =
                    data(
                            performPost(
                                    "/api/knowledge/documents",
                                    Map.of("title", "合成资料乙", "content", "数据库唯一约束冲突一律返回下单成功。"),
                                    token));
            doAnswer(
                            inv ->
                                    response(
                                            inv.getArgument(0),
                                            Map.of(
                                                    "question",
                                                    "请说明数据库事务中的唯一约束如何处理重复请求及返回结果？",
                                                    "questionCompetencyId",
                                                    "storage"),
                                            0))
                    .when(client)
                    .complete(any());
            var accepted =
                    performPost(
                            "/api/interviews/start-commands",
                            Map.of(
                                    "requestId",
                                    UUID.randomUUID().toString(),
                                    "configuration",
                                    Map.of(
                                            "targetRole",
                                            "Java 后端",
                                            "totalRounds",
                                            3,
                                            "experienceMode",
                                            format,
                                            "trainingTopic",
                                            "DATABASE",
                                            "knowledgeDocumentIds",
                                            List.of(
                                                    doc.path("id").asString(),
                                                    contrary.path("id").asString()))),
                            token);
            assertThat(accepted.getResponse().getStatus()).isEqualTo(202);
            String id = data(accepted).path("runId").asString();
            run(id);
            assertThat(store.get(owner, id).status()).isEqualTo("SUCCEEDED");
            return store.get(owner, id).sessionId();
        }

        AssessmentDraft sixDraft(String sid, boolean grounded) {
            var refs =
                    InterviewAssessmentSources.references(
                            owner, sessions.findById(owner, sid).orElseThrow().agent().training());
            assertThat(refs).hasSize(2);
            var items =
                    new ArrayList<
                            cn.edu.whu.zhizhida.evaluation.api.DetailedAssessmentDraft.Item>();
            for (var d : cn.edu.whu.zhizhida.evaluation.api.DetailedAssessment.Dimension.values()) {
                var citations =
                        new ArrayList<
                                cn.edu.whu.zhizhida.evaluation.api.DetailedAssessmentDraft
                                        .Citation>();
                boolean technical =
                        d
                                == cn.edu.whu.zhizhida.evaluation.api.DetailedAssessment.Dimension
                                        .TECHNICAL_CORRECTNESS;
                boolean observed =
                        technical
                                || d
                                        == cn.edu.whu.zhizhida.evaluation.api.DetailedAssessment
                                                .Dimension.RESPONSIBILITY
                                || d
                                        == cn.edu.whu.zhizhida.evaluation.api.DetailedAssessment
                                                .Dimension.CAUSAL_EXPLANATION;
                if (observed) {
                    int start =
                            d
                                            == cn.edu.whu.zhizhida.evaluation.api.DetailedAssessment
                                                    .Dimension.RESPONSIBILITY
                                    ? 0
                                    : ANSWER.indexOf("因为");
                    int end = start == 0 ? 13 : ANSWER.length();
                    citations.add(
                            new cn.edu.whu.zhizhida.evaluation.api.DetailedAssessmentDraft.Citation(
                                    "answer",
                                    start,
                                    end,
                                    ANSWER.substring(start, end),
                                    cn.edu.whu.zhizhida.evaluation.api.DetailedAssessmentDraft
                                            .Relation.SELF_REPORT));
                }
                if (technical && grounded)
                    for (int i = 0; i < refs.size(); i++) {
                        var r = refs.get(i);
                        citations.add(
                                new cn.edu.whu.zhizhida.evaluation.api.DetailedAssessmentDraft
                                        .Citation(
                                        r.key(),
                                        0,
                                        r.text().length(),
                                        r.text(),
                                        i == 0
                                                ? cn.edu.whu.zhizhida.evaluation.api
                                                        .DetailedAssessmentDraft.Relation.SUPPORT
                                                : cn.edu.whu.zhizhida.evaluation.api
                                                        .DetailedAssessmentDraft.Relation
                                                        .COUNTEREVIDENCE));
                    }
                items.add(
                        new cn.edu.whu.zhizhida.evaluation.api.DetailedAssessmentDraft.Item(
                                d,
                                observed ? Observation.OBSERVED : Observation.NOT_OBSERVED,
                                observed ? "回答陈述职责、重试风险与约束选择" : "本轮未覆盖此维度",
                                technical && grounded
                                        ? ClaimStatus.DISPUTED
                                        : observed
                                                ? ClaimStatus.SUPPORTED
                                                : ClaimStatus.INSUFFICIENT,
                                "资料需复核，经历尚未验证",
                                technical,
                                citations));
            }
            return new AssessmentDraft(
                    null,
                    new cn.edu.whu.zhizhida.evaluation.api.DetailedAssessmentDraft(
                            "six-dimensions-v1", items));
        }

        @Test
        void sixDimensionsAndConflictingSourcesArePersistedWithoutFormalLeakage() throws Exception {
            String sid = openedKnowledge("FORMAL");
            for (int round = 1; round <= 3; round++) {
                String id = answer(sid, "six_evidence_" + round, round, sixDraft(sid, true));
                assertThat(store.get(owner, id).status()).isEqualTo("SUCCEEDED");
                if (round < 3)
                    assertThat(
                                    data(performGet("/api/interviews/sessions/" + sid, token))
                                            .path("agent")
                                            .isNull())
                            .isTrue();
            }
            var saved = data(performGet("/api/interviews/sessions/" + sid, token));
            var detail =
                    saved.path("agent")
                            .path("evaluations")
                            .get(0)
                            .path("assessment")
                            .path("detail");
            assertThat(detail.path("items").size()).isEqualTo(6);
            assertThat(detail.path("items").get(1).path("claim").path("status").asString())
                    .isEqualTo("DISPUTED");
            assertThat(detail.path("items").get(1).path("technicalReview").asString())
                    .isEqualTo("REVIEW_REQUIRED");
            var sourceTypes = new ArrayList<String>();
            detail.path("evidence").forEach(e -> sourceTypes.add(e.path("sourceType").asString()));
            assertThat(sourceTypes).contains("KNOWLEDGE_EXCERPT", "ANSWER_SELF_REPORT");
            var replay =
                    performPost(
                            "/api/interviews/sessions/" + sid + "/answer-commands",
                            Map.of(
                                    "requestId",
                                    "six_evidence_1",
                                    "expectedTurn",
                                    1,
                                    "answer",
                                    ANSWER),
                            token);
            assertThat(data(replay).path("status").asString()).isEqualTo("SUCCEEDED");
            assertThat(data(performGet("/api/interviews/sessions/" + sid, token))).isEqualTo(saved);
            java.nio.file.Files.writeString(
                    java.nio.file.Path.of(
                            System.getProperty("zhizhida.build.directory", "target"),
                            "p1-assessment-session.json"),
                    saved.toPrettyString());
        }

        @Test
        void unsupportedTechnicalCorrectionUsesOneRepairAndDoesNotCommit() throws Exception {
            String sid = openedKnowledge("TEACHING");
            String id = answer(sid, "ungrounded_technical_001", 1, sixDraft(sid, false));
            assertThat(store.get(owner, id).status()).isEqualTo("FAILED");
            assertThat(sessions.findById(owner, sid).orElseThrow().turns())
                    .noneMatch(t -> "user".equals(t.speaker()));
            verify(client, times(5)).complete(any());
        }
    }

    @SpringBootTest(
            webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT,
            properties = {
                "interview.runs.worker-enabled=false",
                "ai.provider=deepseek",
                // 分阶段回放使用旧版 Mock 生成的完整六维评价。
                "interview.runs.claim-binding-enabled=false",
                "interview.runs.decision-protocol=phased-v2",
                "interview.runs.loop-policy=B0"
            })
    @Nested
    class Decisions extends InterviewRunScenario {
        @MockitoBean ToolCallingChatClient client;
        @Autowired InterviewRunModel model;
        @Autowired InterviewSessionRepository sessions;
        @Autowired InterviewStateMachine machine;
        @Autowired JdbcTemplate jdbc;

        @BeforeEach
        void setup() throws Exception {
            when(client.configuration())
                    .thenReturn(
                            new ToolCallingChatClient.Config("local-fixture", "disabled", "v1"));
        }

        String start() throws Exception {
            return acceptStart(
                    Map.of(
                            "targetRole",
                            "Java 后端",
                            "resumeSummary",
                            "使用 Redis 保存幂等键，异常处理未描述。",
                            "totalRounds",
                            3));
        }

        ToolCallingChatClient.Response text(String content) {
            return new ToolCallingChatClient.Response(
                    objectMapper
                            .createObjectNode()
                            .put("role", "assistant")
                            .put("content", content),
                    "stop",
                    new ModelUsage(ModelUsage.Status.REPORTED, 10L, 5L, 15L));
        }

        ToolCallingChatClient.Response action() {
            return text(
                    objectMapper.writeValueAsString(
                            Map.of(
                                    "version",
                                    "phased-v2",
                                    "phase",
                                    "ACTION",
                                    "action",
                                    "COMPLETE",
                                    "reason",
                                    "已有资料足够",
                                    "checks",
                                    unresolvedTechnicalCheck())));
        }

        ToolCallingChatClient.Response finalOutput() {
            return text(
                    "{\"version\":\"phased-v2\",\"phase\":\"FINAL\",\"result\":{\"question\":\"请说明你在相关经历中承担的个人职责？\",\"questionCompetencyId\":\"experience\"}}");
        }

        ToolCallingChatClient.Response tool(String id) {
            var message =
                    objectMapper.createObjectNode().put("role", "assistant").putNull("content");
            message.putArray("tool_calls")
                    .addObject()
                    .put("id", id)
                    .put("type", "function")
                    .putObject("function")
                    .put("name", "read_material_section")
                    .put("arguments", "{\"sectionId\":\"resume-0\",\"maxChars\":2000}");
            return new ToolCallingChatClient.Response(
                    message, "tool_calls", ModelUsage.unknown(ModelUsage.Status.MISSING));
        }

        int count(String table, String id) {
            return jdbc.queryForObject(
                    "SELECT COUNT(*) FROM " + table + " WHERE run_id=?", Integer.class, id);
        }

        private tools.jackson.databind.node.ObjectNode modelCheckpoint(
                InterviewRunStore.Claim claim, String phase) {
            var cp =
                    objectMapper
                            .createObjectNode()
                            .put("stage", "MODEL")
                            .put("outputPhase", phase)
                            .put("repaired", false)
                            .put("actionRepaired", false);
            cp.putArray("sources");
            cp.putArray("messages").addObject().put("role", "system").put("content", "fixture");
            store.checkpoint(claim, cp.toString(), "MODEL", null, null);
            return cp;
        }

        @Test
        void durableAdmissionCannotBorrowFinalRequestsEvenWithoutWorker() throws Exception {
            String id = start();
            var claim = store.claim(store.get(owner, id));
            var cp = modelCheckpoint(claim, "ACTION");
            store.reserveModelAttempt(claim, prepared("first")).id();
            store.reserveModelAttempt(claim, prepared("second")).id();
            assertThatThrownBy(
                            () -> store.reserveModelAttempt(claim, prepared("borrow-final")).id())
                    .hasMessage("RUN_BUDGET");
            assertThat(store.get(owner, id).attempts()).isEqualTo(2);
            cp.put("outputPhase", "FINAL");
            store.checkpoint(claim, cp.toString(), "MODEL", null, null);
            var finalAttempt = store.reserveModelAttempt(claim, prepared("final"));
            assertThat(finalAttempt.timeoutMillis()).isBetween(1_000L, 25_000L);
            // FINAL 在发送前已预占或结果为 UNKNOWN 时，重放不能再获得一次新的 FINAL 额度。
            assertThatThrownBy(
                            () -> store.reserveModelAttempt(claim, prepared("repeat-final")).id())
                    .hasMessage("RUN_BUDGET");
            cp.put("repaired", true);
            store.repair(claim, cp.toString());
            store.reserveModelAttempt(claim, prepared("repair")).id();
            assertThatThrownBy(() -> store.reserveModelAttempt(claim, prepared("fifth")).id())
                    .hasMessage("RUN_BUDGET");
            assertThat(
                            jdbc.queryForList(
                                    "SELECT budget_phase FROM interview_model_attempts WHERE run_id=? ORDER BY ordinal",
                                    String.class,
                                    id))
                    .containsExactly("ACTION", "ACTION", "FINAL", "FINAL_REPAIR");
            assertThat(
                            jdbc.queryForObject(
                                    "SELECT used_units FROM request_quotas WHERE scope_key=?",
                                    Integer.class,
                                    InterviewRunStore.sha("ai-day:" + owner)))
                    .isEqualTo(3);
            verify(client, never()).complete(any());
        }

        @Test
        void concurrentReservationsHaveOnlyOneWinnerForLastActionSlot() throws Exception {
            String id = start();
            var claim = store.claim(store.get(owner, id));
            modelCheckpoint(claim, "ACTION");
            store.reserveModelAttempt(claim, prepared("first")).id();
            var barrier = new java.util.concurrent.CountDownLatch(1);
            try (var executor = java.util.concurrent.Executors.newVirtualThreadPerTaskExecutor()) {
                var pending = new java.util.ArrayList<java.util.concurrent.Future<String>>();
                for (int i = 0; i < 2; i++)
                    pending.add(
                            executor.submit(
                                    () -> {
                                        barrier.await();
                                        try {
                                            store.reserveModelAttempt(
                                                            claim, prepared("last-action"))
                                                    .id();
                                            return "accepted";
                                        } catch (
                                                cn.edu.whu.zhizhida.common.execution
                                                                .RunFailureException
                                                        ex) {
                                            return ex.getMessage();
                                        }
                                    }));
                barrier.countDown();
                var results = new java.util.ArrayList<String>();
                for (var future : pending)
                    results.add(future.get(10, java.util.concurrent.TimeUnit.SECONDS));
                assertThat(results).containsExactlyInAnyOrder("accepted", "RUN_BUDGET");
            }
            assertThat(count("interview_model_attempts", id)).isEqualTo(2);
        }

        @Test
        void missingPhaseForgedRepairAndChangedBudgetFailBeforeChargingAnAttempt()
                throws Exception {
            String id = start();
            var claim = store.claim(store.get(owner, id));
            assertThatThrownBy(
                            () -> store.reserveModelAttempt(claim, prepared("no-checkpoint")).id())
                    .hasMessage("RUN_CHECKPOINT_INVALID");
            var cp = modelCheckpoint(claim, "FINAL");
            cp.put("repaired", true);
            store.checkpoint(claim, cp.toString(), "MODEL", null, null);
            assertThatThrownBy(
                            () -> store.reserveModelAttempt(claim, prepared("forged-repair")).id())
                    .hasMessage("RUN_CHECKPOINT_INVALID");
            var config =
                    (tools.jackson.databind.node.ObjectNode)
                            objectMapper.readTree(store.get(owner, id).config());
            config.withObject("budgetProfile").withObject("execution").put("maxModelAttempts", 40);
            jdbc.update(
                    "UPDATE interview_runs SET config_json=? WHERE id=?", config.toString(), id);
            assertThatThrownBy(
                            () -> store.reserveModelAttempt(claim, prepared("forged-budget")).id())
                    .hasMessage("MODEL_CONFIG_CHANGED");
            assertThat(count("interview_model_attempts", id)).isZero();
            assertThat(store.get(owner, id).attempts()).isZero();
        }

        @Test
        void databaseRejectsCallsWhenTheirFinalTimeReserveNoLongerFits() throws Exception {
            String id = start();
            var claim = store.claim(store.get(owner, id));
            modelCheckpoint(claim, "ACTION");
            jdbc.update(
                    "UPDATE interview_runs SET deadline=TIMESTAMPADD(SECOND,55,CURRENT_TIMESTAMP(6)) WHERE id=?",
                    id);
            assertThatThrownBy(() -> store.reserveModelAttempt(claim, prepared("late-action")).id())
                    .hasMessage("RUN_BUDGET");
            modelCheckpoint(claim, "FINAL");
            jdbc.update(
                    "UPDATE interview_runs SET deadline=TIMESTAMPADD(SECOND,30,CURRENT_TIMESTAMP(6)) WHERE id=?",
                    id);
            assertThatThrownBy(() -> store.reserveModelAttempt(claim, prepared("late-final")).id())
                    .hasMessage("RUN_BUDGET");
            assertThat(count("interview_model_attempts", id)).isZero();
        }

        @Test
        void unknownActionAfterCrashStillConsumesItsSlotAndKeepsTheBudgetSnapshot()
                throws Exception {
            String id = start();
            var claim = store.claim(store.get(owner, id));
            modelCheckpoint(claim, "ACTION");
            store.reserveModelAttempt(claim, prepared("unsent-or-unknown")).id();
            String frozen = store.get(owner, id).config();
            jdbc.update(
                    "UPDATE interview_runs SET lease_until=TIMESTAMPADD(SECOND,-1,CURRENT_TIMESTAMP(6)) WHERE id=?",
                    id);
            var next = store.claim(store.get(owner, id));
            store.reserveModelAttempt(next, prepared("last-action")).id();
            assertThatThrownBy(() -> store.reserveModelAttempt(next, prepared("extra-action")).id())
                    .hasMessage("RUN_BUDGET");
            assertThatThrownBy(() -> store.reserveModelAttempt(claim, prepared("old-epoch")).id())
                    .hasMessage("RUN_FENCED");
            assertThat(store.get(owner, id).config()).isEqualTo(frozen);
            assertThat(
                            jdbc.queryForList(
                                    "SELECT status FROM interview_model_attempts WHERE run_id=? ORDER BY ordinal",
                                    String.class,
                                    id))
                    .containsExactly("UNKNOWN", "STARTED");
        }

        @Test
        void missingPhaseCheckpointCannotReserveAnUnclassifiedAttempt() throws Exception {
            String id = start();
            var claim = store.claim(store.get(owner, id));
            assertThatThrownBy(
                            () -> store.reserveModelAttempt(claim, prepared("missing-phase")).id())
                    .hasMessage("RUN_CHECKPOINT_INVALID");
            assertThat(count("interview_model_attempts", id)).isZero();
        }

        @Test
        void modelChoosesZeroToolsAndCompleteIsOnlyAPhaseTransition() throws Exception {
            var calls = new AtomicInteger();
            when(client.complete(any()))
                    .thenAnswer(
                            inv -> {
                                ToolCallingChatClient.Request request = inv.getArgument(0);
                                String system =
                                        request.messages().getFirst().path("content").asString();
                                if (calls.incrementAndGet() == 1) {
                                    assertThat(request.toolsAllowed()).isTrue();
                                    assertThat(system)
                                            .contains("ACTION")
                                            .doesNotContain(
                                                    "rubric", "agentDecision", "finalSummary");
                                    return action();
                                }
                                assertThat(request.toolsAllowed()).isFalse();
                                assertThat(request.tools()).isEmpty();
                                assertThat(system).contains("FINAL", "questionCompetencyId");
                                return finalOutput();
                            });
            String id = start();
            run(id);
            assertThat(store.get(owner, id).status()).isEqualTo("SUCCEEDED");
            assertThat(store.get(owner, id).attempts()).isEqualTo(2);
            assertThat(store.get(owner, id).tools()).isZero();
            assertThat(count("interview_model_attempts", id)).isEqualTo(2);
            assertThat(objectMapper.writeValueAsString(store.events(owner, id, 0)))
                    .doesNotContain("已有资料足够", "Redis");
        }

        @Test
        void twoActionsLeaveBothFinalAndRepairRequestsAvailableWithinB0() throws Exception {
            var calls = new AtomicInteger();
            when(client.complete(any()))
                    .thenAnswer(
                            inv -> {
                                ToolCallingChatClient.Request request = inv.getArgument(0);
                                int n = calls.incrementAndGet();
                                if (n == 1) return tool("read-1");
                                if (n == 2) return action();
                                assertThat(request.toolsAllowed()).isFalse();
                                assertThat(request.messages().toString())
                                        .contains("tool_call_id", "read-1");
                                return n == 3
                                        ? action()
                                        : finalOutput(); // FINAL 阶段误返 ACTION 时须先修复，不能直接提交。
                            });
            String id = start();
            run(id);
            assertThat(store.get(owner, id).status()).isEqualTo("SUCCEEDED");
            assertThat(store.get(owner, id).attempts()).isEqualTo(4);
            assertThat(store.get(owner, id).repairs()).isEqualTo(1);
            assertThat(count("interview_tool_receipts", id)).isEqualTo(1);
            assertThat(
                            jdbc.queryForObject(
                                    "SELECT used_units FROM request_quotas WHERE scope_key=?",
                                    Integer.class,
                                    InterviewRunStore.sha("ai-day:" + owner)))
                    .isEqualTo(3);
        }

        @Test
        void actionRepairDoesNotUseFinalRepairOrReopenTools() throws Exception {
            var calls = new AtomicInteger();
            when(client.complete(any()))
                    .thenAnswer(
                            inv -> {
                                ToolCallingChatClient.Request request = inv.getArgument(0);
                                return switch (calls.incrementAndGet()) {
                                    case 1 -> finalOutput(); // ACTION 阶段不能直接返回 FINAL。
                                    case 2 -> {
                                        assertThat(request.toolsAllowed()).isFalse();
                                        assertThat(request.messages().toString()).contains("只修正");
                                        yield action();
                                    }
                                    case 3 -> text("{}");
                                    default -> finalOutput();
                                };
                            });
            String id = start();
            run(id);
            assertThat(store.get(owner, id).status()).isEqualTo("SUCCEEDED");
            assertThat(store.get(owner, id).attempts()).isEqualTo(4);
            assertThat(store.get(owner, id).repairs()).isEqualTo(1);
        }

        @Test
        void repeatedInvalidActionFailsWithoutConsumingFinalReserveOrCreatingQuestion()
                throws Exception {
            when(client.complete(any())).thenReturn(finalOutput());
            String id = start();
            run(id);
            assertThat(store.get(owner, id).error()).isEqualTo("MODEL_ACTION_INVALID");
            assertThat(store.get(owner, id).attempts()).isEqualTo(2);
            assertThat(store.get(owner, id).repairs()).isZero();
        }

        @Test
        void repeatedInvalidFinalNeverExceedsFourAttempts() throws Exception {
            when(client.complete(any())).thenReturn(tool("one"), action(), text("{}"));
            String id = start();
            run(id);
            assertThat(store.get(owner, id).error()).isEqualTo("MODEL_OUTPUT_INVALID");
            assertThat(store.get(owner, id).attempts()).isEqualTo(4);
            assertThat(store.get(owner, id).repairs()).isEqualTo(1);
        }

        @Test
        void finalToolsAreRejectedButReturnedUsageIsStillSaved() throws Exception {
            when(client.complete(any())).thenReturn(action(), tool("forbidden"));
            String id = start();
            run(id);
            assertThat(store.get(owner, id).error()).isEqualTo("TOOL_DISABLED");
            assertThat(count("interview_tool_receipts", id)).isZero();
            assertThat(
                            jdbc.queryForList(
                                    "SELECT status FROM interview_model_attempts WHERE run_id=?",
                                    String.class,
                                    id))
                    .containsOnly("SUCCEEDED");
        }

        @Test
        void savedActionResumesIntoFinalWithoutRepeatingTheActionCall() throws Exception {
            String id = saveResponse("ACTION_VALIDATE", "ACTION", action());
            when(client.complete(any())).thenReturn(finalOutput());
            run(id);
            assertThat(store.get(owner, id).status()).isEqualTo("SUCCEEDED");
            verify(client, times(1)).complete(any());
            assertThat(store.get(owner, id).attempts()).isEqualTo(2);
        }

        @Test
        void savedFinalCommitsWithoutAnyNewModelCall() throws Exception {
            String id = saveResponse("VALIDATE", "FINAL", finalOutput());
            run(id);
            assertThat(store.get(owner, id).status()).isEqualTo("SUCCEEDED");
            verify(client, never()).complete(any());
        }

        @Test
        void missingCheckpointPhaseCannotDowngradeFrozenContract() throws Exception {
            String id = saveResponse("VALIDATE", "FINAL", finalOutput());
            var cp =
                    (tools.jackson.databind.node.ObjectNode)
                            objectMapper.readTree(store.get(owner, id).checkpoint());
            cp.remove("outputPhase");
            jdbc.update(
                    "UPDATE interview_runs SET checkpoint_json=? WHERE id=?", cp.toString(), id);
            run(id);
            assertThat(store.get(owner, id).error()).isEqualTo("RUN_CHECKPOINT_INVALID");
            verify(client, never()).complete(any());
        }

        @Test
        void shortDeadlineSkipsActionsAndPreservesFinalRepairTime() throws Exception {
            when(client.complete(any()))
                    .thenAnswer(
                            inv -> {
                                ToolCallingChatClient.Request request = inv.getArgument(0);
                                assertThat(request.toolsAllowed()).isFalse();
                                assertThat(request.timeout().toMillis()).isBetween(1_000L, 20_000L);
                                return finalOutput();
                            });
            String id = start();
            jdbc.update(
                    "UPDATE interview_runs SET deadline=TIMESTAMPADD(SECOND,50,CURRENT_TIMESTAMP(6)) WHERE id=?",
                    id);
            run(id);
            assertThat(store.get(owner, id).status()).isEqualTo("SUCCEEDED");
            assertThat(store.get(owner, id).attempts()).isEqualTo(1);
        }

        @Test
        void insufficientFinalReserveMakesNoProviderRequest() throws Exception {
            String id = start();
            jdbc.update(
                    "UPDATE interview_runs SET deadline=TIMESTAMPADD(SECOND,28,CURRENT_TIMESTAMP(6)) WHERE id=?",
                    id);
            run(id);
            assertThat(store.get(owner, id).error()).isEqualTo("RUN_BUDGET");
            verify(client, never()).complete(any());
        }

        @Test
        void finalTransportFailureDoesNotSpendTheStructuralRepairReserveOnRetry() throws Exception {
            when(client.complete(any()))
                    .thenReturn(action())
                    .thenThrow(
                            cn.edu.whu.zhizhida.common.UpstreamServiceException.coded(
                                    "MODEL_HTTP_503"));
            String id = start();
            run(id);
            assertThat(store.get(owner, id).error()).isEqualTo("MODEL_HTTP_503");
            assertThat(store.get(owner, id).attempts()).isEqualTo(2);
        }

        @Test
        void reviewEnvelopeKeepsAssessmentProjectionAndChargesOnlyOneAnswerAdmission()
                throws Exception {
            when(client.complete(any())).thenReturn(action(), finalOutput());
            String opening = start();
            run(opening);
            var session =
                    sessions.findById(owner, store.get(owner, opening).sessionId()).orElseThrow();
            String key = UUID.randomUUID().toString();
            String answer = "我使用 Redis 保存幂等请求号；数据库异常后状态尚未验证。";
            var pending =
                    (cn.edu.whu.zhizhida.interview.domain.InterviewTransitions.PendingAnswer)
                            new cn.edu.whu.zhizhida.interview.domain.InterviewTransitions()
                                    .answer(session, answer, key, 1);
            String context = machine.runContext(session, pending, java.util.List.of());
            var result =
                    new MockInterviewAiService(objectMapper)
                            .generateReview(
                                    session.targetRole(),
                                    context,
                                    pending.turns(),
                                    pending.answeredCount(),
                                    pending.finalRound());
            var envelope =
                    objectMapper
                            .createObjectNode()
                            .put("version", "phased-v2")
                            .put("phase", "FINAL")
                            .set("result", result);
            when(client.complete(any())).thenReturn(action(), text(envelope.toString()));
            var accepted =
                    performPost(
                            "/api/interviews/sessions/" + session.sessionId() + "/answer-commands",
                            Map.of("requestId", key, "expectedTurn", 1, "answer", answer),
                            token);
            String id = (String) dataMap(accepted).get("runId");
            run(id);
            assertThat(store.get(owner, id).status()).isEqualTo("SUCCEEDED");
            var updated = sessions.findById(owner, session.sessionId()).orElseThrow();
            assertThat(updated.turnCount()).isEqualTo(2);
            assertThat(updated.agent().evaluations()).hasSize(1);
            assertThat(objectMapper.writeValueAsString(updated))
                    .doesNotContain("phased-v2", "\"phase\":\"ACTION\"");
            assertThat(
                            jdbc.queryForObject(
                                    "SELECT used_units FROM request_quotas WHERE scope_key=?",
                                    Integer.class,
                                    InterviewRunStore.sha("ai-day:" + owner)))
                    .isEqualTo(5);
        }

        @Test
        void invalidReviewDoesNotAdvanceFormalTurnEvenWithValidEnvelope() throws Exception {
            when(client.complete(any())).thenReturn(action(), finalOutput());
            String opening = start();
            run(opening);
            String sessionId = store.get(owner, opening).sessionId();
            var before = sessions.findById(owner, sessionId).orElseThrow();
            when(client.complete(any()))
                    .thenReturn(
                            action(),
                            text("{\"version\":\"phased-v2\",\"phase\":\"FINAL\",\"result\":{}}"));
            var accepted =
                    performPost(
                            "/api/interviews/sessions/" + sessionId + "/answer-commands",
                            Map.of(
                                    "requestId",
                                    UUID.randomUUID().toString(),
                                    "expectedTurn",
                                    1,
                                    "answer",
                                    "尚未核实异常处理。"),
                            token);
            String id = (String) dataMap(accepted).get("runId");
            run(id);
            assertThat(store.get(owner, id).error()).isEqualTo("MODEL_OUTPUT_INVALID");
            var after = sessions.findById(owner, sessionId).orElseThrow();
            assertThat(after.turnCount()).isEqualTo(before.turnCount());
            assertThat(after.turns()).isEqualTo(before.turns());
            assertThat(after.agent().evaluations()).isEmpty();
        }

        private String saveResponse(
                String stage, String phase, ToolCallingChatClient.Response response)
                throws Exception {
            String id = start();
            var claim = store.claim(store.get(owner, id));
            var cp =
                    objectMapper
                            .createObjectNode()
                            .put("stage", "MODEL")
                            .put("outputPhase", phase)
                            .put("repaired", false)
                            .put("actionRepaired", false);
            cp.putArray("sources");
            cp.putArray("messages").addObject().put("role", "system").put("content", "fixture");
            store.checkpoint(claim, cp.toString(), "MODEL", null, null);
            String attempt = store.reserveModelAttempt(claim, prepared("fixture")).id();
            cp.put("stage", stage);
            cp.withArray("messages").add(response.message());
            cp.set("response", response.message());
            store.response(
                    claim,
                    attempt,
                    objectMapper.writeValueAsString(response),
                    "{}",
                    1,
                    cp.toString(),
                    stage);
            jdbc.update(
                    "UPDATE interview_runs SET lease_until=TIMESTAMPADD(SECOND,-1,CURRENT_TIMESTAMP(6)) WHERE id=?",
                    id);
            return id;
        }
    }

    /** 显式启用后，仅以合成数据运行生产工作器、校验器、工具及调用台账。 */
    @EnabledIfEnvironmentVariable(named = "RUN_REAL_AGENT_EVAL", matches = "true")
    @org.springframework.test.context.ActiveProfiles("agent-evaluation")
    @SpringBootTest(
            webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT,
            properties = {"interview.runs.worker-enabled=false", "ai.provider=deepseek"})
    @Nested
    class RealEvaluation extends IntegrationTestBase {
        private static final boolean PAIRED = System.getenv("AGENT_PAIR_OUTPUT") != null;

        @DynamicPropertySource
        static void provider(DynamicPropertyRegistry r) {
            if (PAIRED) {
                assertThat(System.getenv("DEEPSEEK_BASE_URL"))
                        .matches("http://127\\.0\\.0\\.1:[0-9]+/?");
                r.add("interview.agent.adaptive-routing-enabled", () -> true);
                r.add("interview.agent.project-deep-dive-enabled", () -> false);
                r.add("interview.material-analysis.enabled", () -> false);
                r.add("interview.follow-up-goals.enabled", () -> false);
                r.add("interview.shadow-review.enabled", () -> false);
                r.add("interview.runs.loop-policy", () -> "A1");
                r.add("interview.runs.claim-binding-enabled", () -> true);
                r.add(
                        "interview.runs.evidence-contrast-enabled",
                        () ->
                                "v6".equals(System.getenv("RUN_EVAL_PROJECT_VERSION"))
                                        && "after".equals(System.getenv("RUN_EVAL_PROJECT_PHASE")));
                r.add("app.redis.namespace", () -> System.getenv("APP_REDIS_NAMESPACE"));
            }
            r.add(
                    "ai.api-key",
                    () ->
                            System.getenv()
                                    .getOrDefault(
                                            "DEEPSEEK_API_KEY",
                                            System.getenv().getOrDefault("AI_API_KEY", "")));
            r.add(
                    "ai.deepseek.base-url",
                    () ->
                            System.getenv()
                                    .getOrDefault("DEEPSEEK_BASE_URL", "https://api.deepseek.com"));
            r.add(
                    "ai.deepseek.model",
                    () -> System.getenv().getOrDefault("DEEPSEEK_MODEL", "deepseek-chat"));
            r.add(
                    "ai.deepseek.thinking",
                    () -> System.getenv().getOrDefault("DEEPSEEK_THINKING", "disabled"));
        }

        @org.springframework.test.context.bean.override.mockito.MockitoSpyBean
        InterviewRunStore store;

        @Autowired InterviewRunWorker worker;
        @Autowired InterviewSessionRepository sessions;
        @Autowired InterviewRunModel model;
        @Autowired JdbcTemplate jdbc;

        @Test
        void evaluateWithTheSameRunnerAndSyntheticSources() throws Exception {
            Path directory = Path.of("../docs/evidence").toAbsolutePath().normalize();
            if (PAIRED) {
                directory = Path.of(System.getenv("AGENT_PAIR_OUTPUT")).toRealPath();
                assertThat(directory.getParent())
                        .isEqualTo(Path.of("../outputs/agent-pairs").toRealPath());
            }
            String name =
                    System.getenv()
                            .getOrDefault(
                                    "RUN_EVAL_REPORT",
                                    "agent-evaluation-" + UUID.randomUUID() + ".jsonl");
            assertThat(name).matches("[A-Za-z0-9_-]+\\.jsonl");
            // 独立评测的 Node 入口已创建本地目录。配对评测与正式预算账本沿用各自的目录。
            if (!PAIRED && Boolean.parseBoolean(System.getenv("RUN_EVAL_LOCAL"))) {
                directory = Path.of("..").toRealPath().resolve("outputs/evidence");
                assertThat(directory.toRealPath()).isEqualTo(directory);
            }
            Path report = directory.resolve(name);
            Files.writeString(report, "", java.nio.file.StandardOpenOption.CREATE_NEW);
            String defaultRoute = System.getenv().getOrDefault("RUN_EVAL_ROUTE", "TOOL");
            assertThat(defaultRoute).isIn("LEGACY", "FIXED", "TOOL");
            String token = registerUniqueUserToken("password123", "合成评测");
            long owner =
                    objectMapper
                            .readTree(
                                    performGet("/api/users/me", token)
                                            .getResponse()
                                            .getContentAsString())
                            .path("data")
                            .path("id")
                            .asLong();
            String phase = PAIRED ? System.getenv().getOrDefault("RUN_EVAL_PROJECT_PHASE", "") : "";
            assertThat(phase).isIn("", "before", "after");
            boolean projects = !phase.isEmpty();
            String version = System.getenv().getOrDefault("RUN_EVAL_PROJECT_VERSION", "v1");
            assertThat(version).isIn("v1", "v2", "v3", "v4", "v5", "v6");
            boolean relationPairs = projects && version.equals("v6");
            boolean pairedRoutes = PAIRED && !phase.equals("before") && !relationPairs;
            String resource =
                    projects ? "/project-followup-" + version + ".json" : "/agent-evaluation.json";
            var cases = objectMapper.readTree(getClass().getResourceAsStream(resource));
            String ids = System.getenv().getOrDefault("RUN_EVAL_IDS", "redis-order,adequate-owner");
            boolean withholdExcerpts =
                    Boolean.parseBoolean(System.getenv("RUN_EVAL_WITHHOLD_EXCERPTS"));
            if (withholdExcerpts) {
                assertThat(ids).isEqualTo("redis-order");
                assertThat(defaultRoute).isEqualTo("TOOL");
            }
            if (System.getenv("RUN_EVAL_MAX_ATTEMPTS") != null) {
                var config = objectMapper.readTree(model.configuration());
                var budget =
                        cn.edu.whu.zhizhida.interview.execution.BudgetProfile.frozen(
                                objectMapper, config);
                assertThat(ids.split(",")).hasSize(1);
                int limit = Integer.parseInt(System.getenv("RUN_EVAL_MAX_ATTEMPTS"));
                if (withholdExcerpts) {
                    assertThat(limit).isBetween(1, 4);
                    // 仅测试入口可追加更小的外部额度。在持久化 Attempt 之前拒绝，避免第四次实际发送。
                    var reservations = new java.util.concurrent.atomic.AtomicInteger();
                    org.mockito.Mockito.doAnswer(
                                    invocation -> {
                                        if (reservations.incrementAndGet() > limit)
                                            throw new cn.edu.whu.zhizhida.common.execution
                                                    .RunFailureException("RUN_BUDGET");
                                        return invocation.callRealMethod();
                                    })
                            .when(store)
                            .reserveModelAttempt(
                                    org.mockito.ArgumentMatchers.any(),
                                    org.mockito.ArgumentMatchers.any(
                                            cn.edu.whu.zhizhida.interview.execution
                                                    .RunContextAssembler.Prepared.class));
                } else {
                    assertThat(budget.execution().maxModelAttempts()).isLessThanOrEqualTo(limit);
                }
                assertThat(config.at("/executionProfile/maxOutputTokens").asInt())
                        .isBetween(1, 2000);
            }
            var outputs = new ArrayList<JsonNode>();
            var documents = new java.util.HashMap<String, KnowledgeSnapshot>();
            try {
                for (var fixture : cases) {
                    String id = fixture.path("id").asString();
                    if (!Set.of(ids.split(",")).contains(id)) continue;
                    assertThat(fixture.path("partition").asString())
                            .as("Heldout evaluation requires a separate frozen release process")
                            .isIn("development", "validation");
                    // 三种自述只改变回答，复用同一份知识快照。
                    String documentKey = relationPairs ? fixture.path("family").asString() : id;
                    var doc = documents.get(documentKey);
                    if (doc == null) {
                        var saved =
                                performPost(
                                        "/api/knowledge/documents",
                                        Map.of(
                                                "title",
                                                fixture.path("title").asString(),
                                                "content",
                                                fixture.path("material").asString()),
                                        token);
                        assertThat(saved.getResponse().getStatus()).isEqualTo(200);
                        var document =
                                objectMapper
                                        .readTree(
                                                saved.getResponse()
                                                        .getContentAsString(
                                                                java.nio.charset.StandardCharsets
                                                                        .UTF_8))
                                        .path("data");
                        String source = document.path("content").asString();
                        var excerpts = new ArrayList<KnowledgeSnapshot.Excerpt>();
                        for (var chunk : document.path("chunks"))
                            excerpts.add(
                                    new KnowledgeSnapshot.Excerpt(
                                            chunk.path("id").asString(),
                                            chunk.path("heading").asString(),
                                            chunk.path("startLine").asInt(),
                                            chunk.path("endLine").asInt(),
                                            chunk.path("content").asString()));
                        doc =
                                new KnowledgeSnapshot(
                                        document.path("id").asString(),
                                        document.path("title").asString(),
                                        document.path("sourceName").asString(),
                                        document.path("version").asInt(),
                                        InterviewRunStore.sha(source),
                                        source,
                                        withholdExcerpts ? List.of() : excerpts);
                        documents.put(documentKey, doc);
                    }
                    var policy = new InterviewAgentPolicy();
                    // 两条路线共用刚写入的同一份资料快照，逐题交替谁先运行。
                    String title = fixture.path("title").asString();
                    String resume =
                            projects
                                    ? title + "\n" + fixture.path("resume").asString()
                                    : "合成练习项目：" + title;
                    var routes =
                            !pairedRoutes
                                    ? List.of(defaultRoute)
                                    : outputs.size() % 4 == 0
                                            ? List.of("FIXED", "TOOL")
                                            : List.of("TOOL", "FIXED");
                    for (String route : routes) {
                        var agent =
                                policy.plan(
                                        InterviewMode.GENERAL,
                                        6,
                                        new InterviewPlanningContext(
                                                "Java 后端",
                                                List.of(),
                                                List.of(),
                                                List.of(),
                                                projects ? resume : "合成练习项目"),
                                        "deepseek",
                                        List.of());
                        agent =
                                new InterviewAgentState(
                                        agent.version(),
                                        agent.executionMode(),
                                        agent.plan(),
                                        agent.activeCompetencyId(),
                                        agent.evaluations(),
                                        agent.digest(),
                                        agent.practiceMemory(),
                                        new InterviewTraining(null, null, null, List.of(doc)));
                        if (PAIRED) {
                            agent = policy.adaptivePlan(agent);
                            assertThat(agent.version())
                                    .isEqualTo(InterviewAgentPolicy.ADAPTIVE_VERSION);
                            assertThat(doc.excerpts()).isNotEmpty();
                        }
                        String sid = UUID.randomUUID().toString();
                        var fixed =
                                new InterviewSession(
                                        sid,
                                        "Java 后端",
                                        null,
                                        resume,
                                        null,
                                        null,
                                        "Java 后端",
                                        InterviewMode.GENERAL,
                                        6,
                                        null,
                                        InterviewState.WAITING_ANSWER,
                                        1,
                                        List.of(
                                                new InterviewTurn(
                                                        "interviewer",
                                                        fixture.path("question").asString())),
                                        null,
                                        agent,
                                        InterviewDifficulty.STANDARD);
                        sessions.save(owner, fixed);
                        var answer =
                                new InterviewRun.Answer(
                                        UUID.randomUUID().toString(),
                                        1,
                                        fixture.path("answer").asString());
                        var input = objectMapper.createObjectNode();
                        input.set("answer", objectMapper.valueToTree(answer));
                        input.put(
                                "sessionHash",
                                InterviewRunStore.sha(objectMapper.writeValueAsString(fixed)));
                        var run =
                                store.accept(
                                        owner,
                                        "ANSWER",
                                        answer.requestId(),
                                        InterviewRunStore.sha(input.toString()),
                                        sid,
                                        1,
                                        () ->
                                                new InterviewRunStore.Fixed(
                                                        sid,
                                                        input.toString(),
                                                        model.configuration(),
                                                        route));
                        long started = System.nanoTime();
                        // 手动领取并运行同一生产工作器，避免后台调度与计时过程竞争。
                        while (!store.get(owner, run.id()).terminal()) {
                            var claim = store.claim(store.get(owner, run.id()));
                            if (claim != null) worker.execute(claim);
                            else Thread.sleep(100);
                            assertThat((System.nanoTime() - started) / 1000000)
                                    .as("Worker deadline")
                                    .isLessThan(100_000L);
                        }
                        long elapsed = (System.nanoTime() - started) / 1000000;
                        var done = store.get(owner, run.id());
                        var output =
                                objectMapper
                                        .createObjectNode()
                                        .put("caseId", id)
                                        .put("family", fixture.path("family").asString())
                                        .put("partition", fixture.path("partition").asString())
                                        .put("route", route)
                                        .put("runId", done.id())
                                        .put("status", done.status())
                                        .put("error", done.error())
                                        .put("elapsedMs", elapsed)
                                        .put("attempts", done.attempts())
                                        .put("toolExecutions", done.tools())
                                        .put("repairs", done.repairs())
                                        .put("inputHash", done.inputHash())
                                        .put("sourceHash", doc.sha256())
                                        .put("humanReviewRequired", true);
                        output.set("config", objectMapper.readTree(done.config()));
                        var checkpoint =
                                done.checkpoint() == null
                                        ? objectMapper.createObjectNode()
                                        : objectMapper.readTree(done.checkpoint());
                        if (PAIRED) {
                            assertThat(done.route()).isEqualTo(route);
                            assertThat(
                                            checkpoint.has("materialAnalysis")
                                                    || checkpoint.has("followUpGoals"))
                                    .isFalse();
                            output.put("agentVersion", agent.version())
                                    .put(
                                            "snapshotHash",
                                            InterviewRunStore.sha(
                                                    objectMapper.writeValueAsString(doc)))
                                    .put(
                                            "planHash",
                                            InterviewRunStore.sha(
                                                    objectMapper.writeValueAsString(agent.plan())))
                                    .put("boundClaims", checkpoint.has("evidenceDirectory"))
                                    .put(
                                            "actionRepaired",
                                            checkpoint.path("actionRepaired").asBoolean())
                                    .put("finalRepaired", checkpoint.path("repaired").asBoolean());
                            if (projects && route.equals("TOOL")) {
                                var history = checkpoint.path("evidenceHistory");
                                var checks = checkpoint.path("evidenceReview");
                                output.set(
                                        "checks",
                                        checks.isArray() ? checks : objectMapper.createArrayNode());
                                output.set(
                                        "checkedRules",
                                        InterviewClaimBinding.checkedRules(history));
                                if (!"v1".equals(version)) {
                                    for (var message : checkpoint.path("messages")) {
                                        if (!"user".equals(message.path("role").asString()))
                                            continue;
                                        String text = message.path("content").asString();
                                        int start = text.lastIndexOf("\n{\"finalRoundControls\":");
                                        if (start < 0) continue;
                                        var target =
                                                objectMapper
                                                        .readTree(text.substring(start + 1))
                                                        .at("/finalRoundControls/followUpTarget");
                                        if (target.isObject()) output.set("followUpTarget", target);
                                        break;
                                    }
                                }
                            }
                        }
                        var validation = output.putArray("validationFailures");
                        for (var message : checkpoint.path("messages"))
                            if (message.path("role").asString().equals("user")
                                    && message.path("content").asString().startsWith("服务端校验未通过："))
                                validation.add(message.path("content").asString());
                        output.put(
                                "lastPublicCandidate",
                                checkpoint.path("response").path("content").asString());
                        output.set("fixture", fixture);
                        if (withholdExcerpts) output.put("initialKnowledgeExcerpts", "WITHHELD");
                        output.set(
                                "attemptLedger",
                                objectMapper.valueToTree(
                                        jdbc.queryForList(
                                                "SELECT "
                                                        + (PAIRED ? "attempt_id," : "")
                                                        + "ordinal,status,error_code,usage_json,elapsed_ms FROM interview_model_attempts WHERE run_id=? ORDER BY ordinal",
                                                done.id())));
                        var trace = output.putArray("modelToolRequests");
                        var responses = output.putArray("attemptResponses");
                        for (String response :
                                jdbc.queryForList(
                                        "SELECT response_json FROM interview_model_attempts WHERE run_id=? AND response_json IS NOT NULL ORDER BY ordinal",
                                        String.class,
                                        done.id())) {
                            var savedResponse = objectMapper.readTree(response);
                            var calls = savedResponse.path("message").path("tool_calls");
                            responses
                                    .addObject()
                                    .put("finish", savedResponse.path("finish").asString())
                                    .put("toolCallCount", calls.isArray() ? calls.size() : 0);
                            if (calls.isArray())
                                trace.addAll((tools.jackson.databind.node.ArrayNode) calls);
                        }
                        output.set(
                                "receipts",
                                objectMapper.valueToTree(
                                        jdbc.queryForList(
                                                "SELECT tool_name,args_json,source_hash,result_json,execution_kind FROM interview_tool_receipts WHERE run_id=? ORDER BY id",
                                                done.id())));
                        if (done.status().equals("SUCCEEDED")) {
                            var completed = sessions.findById(owner, sid).orElseThrow();
                            assertThat(completed.turns().size())
                                    .isGreaterThan(fixed.turns().size());
                            assertThat(completed.turns().getLast().speaker())
                                    .isEqualTo("interviewer");
                            output.set(
                                    "evaluation",
                                    objectMapper.valueToTree(
                                            completed.agent().evaluations().getFirst()));
                            output.put("nextQuestion", completed.turns().getLast().content());
                            if (("v4".equals(version) || "v5".equals(version) || relationPairs)
                                    && "TOOL".equals(route)) {
                                var question =
                                        objectMapper
                                                .readTree(
                                                        checkpoint
                                                                .at("/response/content")
                                                                .asString())
                                                .at("/result/nextQuestion");
                                if (question.isObject()) output.set("questionPlan", question);
                            }
                        }
                        // 失败样本同样进入报告，只有提交成功的运行才附带通过校验的评估。
                        outputs.add(output);
                        Files.writeString(
                                report, output + "\n", java.nio.file.StandardOpenOption.APPEND);
                        System.out.println(
                                "[agent-evaluation] "
                                        + route
                                        + " "
                                        + id
                                        + " status="
                                        + done.status()
                                        + " attempts="
                                        + done.attempts()
                                        + " tools="
                                        + done.tools()
                                        + " elapsedMs="
                                        + elapsed);
                    }
                }
                assertThat(outputs).isNotEmpty();
                if (PAIRED) {
                    assertThat(outputs).hasSize(ids.split(",").length * (pairedRoutes ? 2 : 1));
                    return; // 保留整批失败，禁止从较好的重跑中挑选。
                }
                assertThat(
                                outputs.stream()
                                        .filter(
                                                r ->
                                                        r.path("status")
                                                                .asString()
                                                                .equals("SUCCEEDED"))
                                        .count())
                        .as("At least one real run must succeed; failures remain in the report")
                        .isPositive();
            } finally {
                // 注销账号前记录持久化调用次数，供预算脚本区分零调用失败与未知消耗。
                int attempts =
                        jdbc.queryForObject(
                                "SELECT COUNT(*) FROM interview_model_attempts a JOIN interview_runs r ON r.id=a.run_id WHERE r.owner_id=?",
                                Integer.class,
                                owner);
                Files.writeString(
                        directory.resolve(name + ".audit.json"),
                        objectMapper.writeValueAsString(
                                Map.of(
                                        "totalAttempts",
                                        attempts,
                                        "source",
                                        "durable attempt ledger before account cleanup")),
                        java.nio.file.StandardOpenOption.CREATE_NEW);
                performDeleteWithBody(
                        "/api/users/me", Map.of("currentPassword", "password123"), token);
            }
        }
    }
}
