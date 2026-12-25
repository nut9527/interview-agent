package cn.edu.whu.zhizhida.interview;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

import cn.edu.whu.zhizhida.ai.api.ModelUsage;
import cn.edu.whu.zhizhida.ai.api.ToolCallingChatClient;
import cn.edu.whu.zhizhida.common.Sha256;
import cn.edu.whu.zhizhida.interview.api.InterviewPlanningContext;
import cn.edu.whu.zhizhida.interview.api.InterviewSession;
import cn.edu.whu.zhizhida.interview.api.InterviewState;
import cn.edu.whu.zhizhida.interview.api.InterviewTraining;
import cn.edu.whu.zhizhida.interview.api.KnowledgeSnapshot;
import cn.edu.whu.zhizhida.interview.domain.InterviewAgentPolicy;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.context.bean.override.mockito.MockitoBean;

/** 同一份非空摘录和检索计划，只有真实执行的模型工具请求才能新增可引用的 E3。 */
@SpringBootTest(
        webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT,
        properties = {
            "ai.provider=deepseek",
            "interview.runs.worker-enabled=false",
            "interview.runs.loop-policy=A1",
            "interview.agent.adaptive-routing-enabled=true",
            "interview.runs.claim-binding-enabled=true",
            "interview.runs.evidence-contrast-enabled=true",
            "agent.vector.enabled=false"
        })
class InterviewActiveSearchIT extends InterviewRunScenario {
    @MockitoBean ToolCallingChatClient client;
    @Autowired InterviewSessionRepository sessions;
    @Autowired JdbcTemplate jdbc;
    private InterviewSession session;
    private static final String ANSWER = "我负责的夜间补偿允许两小时内自动重放。";
    private static final String RULE = "批次首次到达后 47 分钟内可自动重放。";
    private static final String QUESTION = "手册规定的 47 分钟与两小时不同，你们并发补偿实际采用哪个重放窗口？";

    @BeforeEach
    void prepare() throws Exception {
        when(client.configuration())
                .thenReturn(new ToolCallingChatClient.Config("active-search", "disabled", "v1"));
        String text = "# 日间交易\n按 DAY_GUARD 唯一约束去重。\n\n# 夜间补偿\n" + RULE;
        var saved =
                performPost(
                        "/api/knowledge/documents",
                        Map.of("title", "支付手册", "content", text),
                        token);
        assertThat(saved.getResponse().getStatus()).isEqualTo(200);
        var doc = objectMapper.valueToTree(dataMap(saved));
        assertThat(doc.path("chunks")).hasSize(2);
        var first = doc.at("/chunks/0");
        var initial =
                new KnowledgeSnapshot.Excerpt(
                        first.path("id").asString(),
                        first.path("heading").asString(),
                        first.path("startLine").asInt(),
                        first.path("endLine").asInt(),
                        first.path("content").asString());
        var snapshot =
                new KnowledgeSnapshot(
                        doc.path("id").asString(),
                        doc.path("title").asString(),
                        doc.path("sourceName").asString(),
                        doc.path("version").asInt(),
                        Sha256.hex(text),
                        text,
                        List.of(initial));
        var training =
                new InterviewTraining(
                        InterviewTraining.Topic.CONCURRENCY, null, null, List.of(snapshot));
        var policy = new InterviewAgentPolicy();
        var agent =
                policy.adaptivePlan(
                        policy.trainingPlan(
                                training,
                                new InterviewPlanningContext(
                                        "Java 后端", List.of(), List.of(), List.of(), ""),
                                "deepseek",
                                List.of(),
                                null));
        session =
                new InterviewSession(
                                UUID.randomUUID().toString(),
                                "Java 后端",
                                null,
                                "",
                                InterviewState.WAITING_ANSWER,
                                1,
                                List.of(
                                        new InterviewSession.InterviewTurn(
                                                "interviewer", "并发补偿时，手册允许在什么条件下自动重放？")))
                        .withAgent(agent);
        sessions.save(owner, session);
    }

    private ToolCallingChatClient.Response reply(String content) {
        return new ToolCallingChatClient.Response(
                objectMapper.createObjectNode().put("role", "assistant").put("content", content),
                "stop",
                ModelUsage.unknown(ModelUsage.Status.MISSING));
    }

    private ToolCallingChatClient.Response plan() {
        return reply(
                """
                {"version":"phased-v2","phase":"ACTION","action":"REVISE","reason":"摘录只有日间交易",
                 "checks":[{"dimension":"TECHNICAL_CORRECTNESS","claim":"夜间补偿重放窗口",
                            "status":"INSUFFICIENT","evidence":[],"nextAction":"查阅夜间补偿的重放窗口"}]}
                """);
    }

    private ToolCallingChatClient.Response search() {
        var message = objectMapper.createObjectNode().put("role", "assistant").putNull("content");
        message.putArray("tool_calls")
                .addObject()
                .put("id", "night-search")
                .put("type", "function")
                .putObject("function")
                .put("name", "search_knowledge")
                .put(
                        "arguments",
                        objectMapper.writeValueAsString(Map.of("query", "夜间补偿 自动重放", "topK", 1)));
        return new ToolCallingChatClient.Response(
                message, "tool_calls", ModelUsage.unknown(ModelUsage.Status.MISSING));
    }

    private ToolCallingChatClient.Response check() {
        return reply(
                """
                {"version":"phased-v2","phase":"ACTION","action":"COMPLETE","reason":"已核对夜间规则",
                 "checks":[{"dimension":"TECHNICAL_CORRECTNESS","claim":"两小时与手册的 47 分钟不同",
                            "status":"CONTRADICTED","contrast":{"answer":"两小时","rule":"47 分钟"},
                            "evidence":[{"evidenceId":"E1","quote":"%s"},
                            {"evidenceId":"E3","quote":"%s"}]}]}
                """
                        .formatted(ANSWER, RULE));
    }

    private ToolCallingChatClient.Response review(String question) {
        return reply(
                """
                {"version":"phased-v2","phase":"FINAL","result":{
                  "claimIds":["C1"],"feedback":"夜间补偿的重放窗口与手册不同。","nextQuestion":"%s",
                  "agentDecision":{"level":"PARTIAL","evidence":"%s","gap":"未说明重放窗口的依据",
                    "action":"FOLLOW_UP","nextCompetencyId":"concurrency","probe":"CLARIFY",
                    "reason":"核实夜间重放边界","practice":"核对支付手册","intent":"明确重放时限",
                    "focus":{"dimension":"TECHNICAL_CORRECTNESS","scenario":"CURRENT",
                             "claimToVerify":"夜间补偿的重放窗口","expectedEvidence":"实际重放时限及依据"}}}}
                """
                        .formatted(question, ANSWER));
    }

    @Test
    void aBoundaryProbePreservesOnlyTheVerifiedTrialAndTheSelectedFailureScenarioOnRepair()
            throws Exception {
        String method = "夜间补偿允许 47 分钟内自动重放。";
        String trial = "我用单笔请求验证了窗口内重放成功。";
        String question = "假设第一次并发补偿已入账但回执丢失，窗口内再次重放，同一笔补偿是否会重复入账？";
        var accepted =
                reply(
                        """
                {"version":"phased-v2","phase":"ACTION","action":"COMPLETE","reason":"已核对基础规则",
                 "checks":[{"dimension":"TECHNICAL_CORRECTNESS","claim":"窗口为47分钟","status":"SUPPORTED",
                  "boundary":{"verified":"%s","axis":"FAILURE"},
                  "evidence":[{"evidenceId":"E1","quote":"%s"},{"evidenceId":"E3","quote":"%s"}]}]}
                """
                                .formatted(trial, method, RULE));
        var result =
                """
                {"version":"phased-v2","phase":"FINAL","result":{
                  "claimIds":["C1"],"feedback":"已核对重放窗口。","nextQuestion":%s,
                  "agentDecision":{"level":"PARTIAL","evidence":"%s","gap":"缺少回执丢失后的验证",
                    "action":"FOLLOW_UP","nextCompetencyId":"concurrency","probe":"COUNTEREXAMPLE",
                    "reason":"核实重复入账","practice":"模拟回执丢失","intent":"核实重放的最终结果",
                    "focus":{"dimension":"TECHNICAL_CORRECTNESS","scenario":"FAILURE",
                             "claimToVerify":"回执丢失后重放能否避免重复入账","expectedEvidence":"入账记录数"}}}}
                """;
        String plan =
                """
                {"goal":"并发补偿时，手册允许在什么条件下自动重放","subject":"同一笔补偿","predicate":"会重复入账",
                 "condition":"第一次并发补偿已入账但回执丢失，窗口内再次重放"}
                """;
        when(client.complete(any()))
                .thenReturn(
                        search(),
                        accepted,
                        reply(result.formatted(plan.replace("回执丢失", "回执丢失或请求超时"), trial)),
                        reply(result.formatted(plan, trial)));
        String id = acceptAnswer(session.sessionId(), "boundary-repair", 1, method + trial);
        runSuccessfully(id);
        var captured = ArgumentCaptor.forClass(ToolCallingChatClient.Request.class);
        verify(client, times(4)).complete(captured.capture());
        var calls = captured.getAllValues();
        assertThat(calls.getFirst().messages().getFirst().path("content").asString())
                .contains("boundary", "verified");
        for (var request : calls.subList(2, 4)) {
            assertScopedFinal(request, method + trial, List.of(RULE));
            assertThat(request.messages().getLast().path("content").asString())
                    .contains(
                            "\"verified\":\"" + trial + "\"",
                            "\"axis\":\"FAILURE\"",
                            "TEST_BOUNDARY",
                            "中断点")
                    .doesNotContain("两个操作交错", "谁写的代码");
        }
        assertThat(calls.getLast().messages().getLast().path("content").asString())
                .contains("去掉备选分支", "subject", "predicate", "goal")
                .doesNotContain("回执丢失或请求超时");
        assertThat(store.get(owner, id).repairs()).isEqualTo(1);
        assertThat(
                        sessions.findById(owner, session.sessionId())
                                .orElseThrow()
                                .turns()
                                .getLast()
                                .content())
                .isEqualTo(question);
    }

    @Test
    void inventedOppositeGetsOneRepairBeforeTheConflictIsUsed() throws Exception {
        String bad =
                check().message()
                        .path("content")
                        .asString()
                        .replace("\"rule\":\"47 分钟\"", "\"rule\":\"批次当天自动关闭\"");
        when(client.complete(any())).thenReturn(search(), reply(bad), check(), review(QUESTION));
        String id = acceptAnswer(session.sessionId(), "contrast-repair", 1, ANSWER);
        runSuccessfully(id);
        var captured = ArgumentCaptor.forClass(ToolCallingChatClient.Request.class);
        verify(client, times(4)).complete(captured.capture());
        var calls = captured.getAllValues();
        assertThat(calls.get(2).messages().getLast().path("content").asString())
                .contains("contrast.answer", "contrast.rule")
                .doesNotContain("批次当天自动关闭");
        assertScopedFinal(calls.getLast(), ANSWER, List.of(RULE));
        assertThat(calls.getLast().messages().toString())
                .contains("RECONCILE")
                .doesNotContain("批次当天自动关闭");
        assertThat(store.get(owner, id).tools()).isEqualTo(1);
        assertThat(
                        sessions.findById(owner, session.sessionId())
                                .orElseThrow()
                                .turns()
                                .getLast()
                                .content())
                .isEqualTo(QUESTION);
    }

    @Test
    void multipleQuestionsReuseTheVerifiedTargetDuringTheSingleRepair() throws Exception {
        when(client.complete(any()))
                .thenReturn(search(), check(), review("谁维护手册？" + QUESTION), review(QUESTION));
        String id = acceptAnswer(session.sessionId(), "focus-repair", 1, ANSWER);
        runSuccessfully(id);
        var captured = ArgumentCaptor.forClass(ToolCallingChatClient.Request.class);
        verify(client, times(4)).complete(captured.capture());
        var calls = captured.getAllValues();
        for (var request : calls.subList(2, 4)) {
            assertScopedFinal(request, ANSWER, List.of(RULE));
            assertThat(request.messages().getLast().path("content").asString())
                    .contains(
                            "\"condition\":\"" + RULE + "\"",
                            "\"answerAtIssue\":\"" + ANSWER + "\"",
                            "RECONCILE")
                    .doesNotContain("TEST_BOUNDARY", "谁维护手册");
        }
        assertThat(calls.getLast().messages().getLast().path("content").asString())
                .contains("仅末尾写一个问号");
        assertThat(store.get(owner, id).repairs()).isEqualTo(1);
        assertThat(store.get(owner, id).tools()).isEqualTo(1);
        assertThat(
                        sessions.findById(owner, session.sessionId())
                                .orElseThrow()
                                .turns()
                                .getLast()
                                .content())
                .isEqualTo(QUESTION);
    }

    @Test
    void toolResultExpandsCatalogAndSupportsCommittedQuestion() throws Exception {
        when(client.complete(any())).thenReturn(plan(), search(), check(), review(QUESTION));
        String id = acceptAnswer(session.sessionId(), "search-answer", 1, ANSWER);
        runSuccessfully(id);
        var captured = ArgumentCaptor.forClass(ToolCallingChatClient.Request.class);
        verify(client, times(4)).complete(captured.capture());
        var calls = captured.getAllValues();
        for (var request : calls.subList(0, 2)) {
            assertThat(request.toolsAllowed()).isTrue();
            assertThat(request.messages().toString()).contains("DAY_GUARD").doesNotContain(RULE);
        }
        var after = calls.get(2).messages();
        assertThat(after.get(1).path("content").asString()).contains("\"evidenceId\":\"E3\"", RULE);
        assertThat(after)
                .anyMatch(
                        m ->
                                m.path("role").asString().equals("tool")
                                        && m.path("tool_call_id").asString().equals("night-search")
                                        && m.path("content").asString().contains(RULE));
        assertScopedFinal(calls.getLast(), ANSWER, List.of(RULE));
        assertThat(calls.getLast().messages().getLast().path("content").asString())
                .contains(
                        "\"followUpTarget\":{",
                        "\"mode\":\"RECONCILE\"",
                        "\"claimId\":\"C1\"",
                        "\"condition\":\"" + RULE + "\"");
        assertThat(
                        jdbc.queryForList(
                                "SELECT execution_kind FROM interview_tool_receipts WHERE run_id=?"
                                        + " AND tool_name='search_knowledge' AND tool_call_id='night-search'",
                                String.class,
                                id))
                .containsExactly("EXECUTED");
        assertThat(store.get(owner, id).tools()).isEqualTo(1);
        var committed = sessions.findById(owner, session.sessionId()).orElseThrow();
        assertThat(committed.turnCount()).isEqualTo(2);
        assertThat(committed.turns().getLast().content()).isEqualTo(QUESTION);
        assertThat(committed.agent().evaluations().getFirst().assessment().detail().evidence())
                .anyMatch(e -> RULE.equals(e.quote()));
    }

    private void assertScopedFinal(
            ToolCallingChatClient.Request request, String answer, List<String> rules) {
        assertThat(request.toolsAllowed()).isFalse();
        assertThat(request.messages())
                .noneMatch(m -> "tool".equals(m.path("role").asString()) || m.has("tool_calls"));
        var contents = request.messages().stream().map(m -> m.path("content").asString()).toList();
        assertThat(String.join("\n", contents))
                .contains(answer, "checkedRules=" + objectMapper.writeValueAsString(rules))
                .doesNotContain("DAY_GUARD", "night-search", "# 夜间补偿");
    }

    @Test
    void unrelatedRuleAndActionReasonStayOutOfFinalAndItsRepair() throws Exception {
        String answer = "我负责跨境退款，补偿重放按手册执行。";
        String question = "跨境退款并发补偿时，你们如何确定能否自动重放？";
        var unrelated =
                reply(
                        """
                {"version":"phased-v2","phase":"ACTION","action":"COMPLETE",
                 "reason":"查到夜间补偿的 47 分钟限制，但没有跨境退款规则",
                 "checks":[{"dimension":"TECHNICAL_CORRECTNESS","claim":"跨境退款的重放窗口",
                            "status":"INSUFFICIENT","evidence":[]}]}
                """);
        var invalid =
                reply(
                        """
                {"version":"phased-v2","phase":"FINAL","result":{"claimIds":["C1"]}}
                """);
        var repair =
                reply(
                        """
                {"version":"phased-v2","phase":"FINAL","result":{
                  "claimIds":[],"feedback":"需要补充跨境退款的重放条件。","nextQuestion":"%s",
                  "agentDecision":{"level":"PARTIAL","evidence":"%s","gap":"缺少跨境退款的重放条件",
                    "action":"FOLLOW_UP","nextCompetencyId":"concurrency","probe":"CLARIFY",
                    "reason":"核实并发补偿边界","practice":"举例说明重放限制","intent":"明确重放条件",
                    "focus":{"dimension":"TECHNICAL_CORRECTNESS","scenario":"CURRENT",
                             "claimToVerify":"跨境退款的重放条件","expectedEvidence":"可重放的判断标准"}}}}
                """
                                .formatted(question, answer));
        when(client.complete(any())).thenReturn(search(), unrelated, invalid, repair);
        String id = acceptAnswer(session.sessionId(), "cross-border", 1, answer);
        runSuccessfully(id);
        var captured = ArgumentCaptor.forClass(ToolCallingChatClient.Request.class);
        verify(client, times(4)).complete(captured.capture());
        var calls = captured.getAllValues();
        assertThat(calls.get(1).messages())
                .anyMatch(
                        m ->
                                "tool".equals(m.path("role").asString())
                                        && m.path("content").asString().contains(RULE));
        for (var request : calls.subList(2, 4)) {
            assertScopedFinal(request, answer, List.of());
            assertThat(request.messages())
                    .anyMatch(
                            m ->
                                    m.path("content")
                                            .asString()
                                            .contains(
                                                    "\"followUpTarget\":{\"mode\":\"FIND_FACT\"}"));
            assertThat(request.messages().toString()).doesNotContain("47 分钟", "查到夜间补偿");
        }
        assertThat(store.get(owner, id).repairs()).isEqualTo(1);
        var committed = sessions.findById(owner, session.sessionId()).orElseThrow();
        assertThat(committed.turnCount()).isEqualTo(2);
        assertThat(committed.turns().getLast().content()).isEqualTo(question);
    }

    @Test
    void planAloneCannotAuthorizeEvenAnExactQuoteFromTheHiddenChunk() throws Exception {
        when(client.complete(any())).thenReturn(plan(), check(), check());
        String id = acceptAnswer(session.sessionId(), "plan-answer", 1, ANSWER);
        run(id);
        var row = store.get(owner, id);
        assertThat(row.error()).isEqualTo("MODEL_ACTION_INVALID");
        assertThat(row.attempts()).isEqualTo(3);
        assertThat(row.tools()).isZero();
        assertThat(
                        jdbc.queryForObject(
                                "SELECT COUNT(*) FROM interview_tool_receipts WHERE run_id=?",
                                Long.class,
                                id))
                .isZero();
        assertThat(objectMapper.readTree(row.checkpoint()).path("evidenceDirectory").has("E3"))
                .isFalse();
        assertThat(sessions.findById(owner, session.sessionId()).orElseThrow().turnCount())
                .isEqualTo(1);
    }
}
