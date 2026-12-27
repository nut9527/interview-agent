package cn.edu.whu.zhizhida.interview;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

import cn.edu.whu.zhizhida.ai.api.ModelUsage;
import cn.edu.whu.zhizhida.ai.api.ToolCallingChatClient;
import cn.edu.whu.zhizhida.interview.api.InterviewFollowUpGoals;
import cn.edu.whu.zhizhida.interview.execution.InterviewRunStore;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentLinkedQueue;
import java.util.stream.Stream;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.Arguments;
import org.junit.jupiter.params.provider.MethodSource;
import org.junit.jupiter.params.provider.ValueSource;
import org.mockito.ArgumentCaptor;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.server.LocalServerPort;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

/** 仅替换模型传输。固定事实提取和问句，验证 HTTP、Worker、目标约束、真实提交与回读。 */
@SpringBootTest(
        webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT,
        properties = {
            "ai.provider=deepseek",
            "interview.runs.worker-enabled=false",
            "interview.runs.loop-policy=A1",
            "interview.agent.adaptive-routing-enabled=true",
            "interview.runs.claim-binding-enabled=true",
            "interview.runs.fact-planning-enabled=true",
            "agent.vector.enabled=false"
        })
class FactPlanningIT extends InterviewRunScenario {
    @LocalServerPort int port;
    @MockitoBean ToolCallingChatClient client;
    @Autowired InterviewSessionRepository sessions;

    private static final HttpClient HTTP =
            HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(5)).build();

    private record Answer(String quote, String value, String target, String question) {
        Answer reword(String text) {
            return new Answer(text, value, target, question);
        }
    }

    private record Family(
            String id,
            String relation,
            String subject,
            String stage,
            String condition,
            String opening,
            Answer original,
            String paraphrase,
            Answer reversed,
            Answer insufficient) {
        Map<String, Answer> variants() {
            return Map.of(
                    "original",
                    original,
                    "paraphrase",
                    original.reword(paraphrase),
                    "reversed",
                    reversed,
                    "insufficient",
                    insufficient);
        }
    }

    private static Answer unknown(String quote, String question) {
        return new Answer(quote, "UNKNOWN", "CLARIFY_FACT", question);
    }

    // 每组的开场问题、主体、阶段和适用条件相同。目标预标独立于生产策略。
    private static final Family ACK =
            new Family(
                    "order-ack",
                    "ORDER",
                    "订单消费",
                    "确认消息",
                    "相对订单事务提交",
                    "你负责的订单消费者如何确认消息？",
                    new Answer(
                            "我负责订单消费，事务提交后才 ACK",
                            "AFTER",
                            "DEDUP_AFTER",
                            "提交后 ACK 丢失，如何避免重投时再次更新订单？"),
                    "我等订单事务成功提交，再给消息队列回确认",
                    new Answer(
                            "我负责订单消费，先 ACK 再写订单", "BEFORE", "RECOVER_BEFORE", "确认后写库前进程崩溃，如何发现漏单？"),
                    unknown("我负责用 Redis 保存消息编号", "订单提交和消息确认哪一步先完成？"));

    private static final List<Family> FAMILIES =
            List.of(
                    ACK,
                    new Family(
                            "order-offset",
                            "ORDER",
                            "导入任务",
                            "推进游标",
                            "相对分批落库",
                            "你负责的导入任务如何记录进度？",
                            new Answer(
                                    "我先推进游标，再写入本批数据",
                                    "BEFORE",
                                    "RECOVER_BEFORE",
                                    "游标推进后落库失败，如何补回被跳过的数据？"),
                            "我把进度记好才会开始写这一批数据",
                            new Answer(
                                    "我在本批写入成功后才更新游标",
                                    "AFTER",
                                    "DEDUP_AFTER",
                                    "落库成功但游标更新失败，重跑时如何去重？"),
                            unknown("我负责为导入任务记录进度", "更新游标和分批写入哪个先完成？")),
                    new Family(
                            "boundary-expiry",
                            "BOUNDARY",
                            "优惠券",
                            "核销",
                            "截止时刻",
                            "你负责的核销服务如何判断优惠券时效？",
                            new Answer(
                                    "我允许在截止时刻核销优惠券",
                                    "INCLUSIVE",
                                    "TEST_INCLUDED",
                                    "如何验证恰好到截止时刻仍能核销？"),
                            "我让优惠券过了截止时刻才失效",
                            new Answer(
                                    "我在到达截止时刻时就拒绝核销",
                                    "EXCLUSIVE",
                                    "TEST_EXCLUDED",
                                    "如何验证恰好到截止时刻就拒绝核销？"),
                            unknown("我在核销接口检查优惠券有效期", "刚好到截止时刻能核销吗？")),
                    new Family(
                            "boundary-length",
                            "BOUNDARY",
                            "昵称",
                            "长度校验",
                            "上限二十个字符",
                            "以二十个字符为界，你负责的昵称校验如何判断长度？",
                            new Answer(
                                    "我只接受长度小于二十个字符的昵称",
                                    "EXCLUSIVE",
                                    "TEST_EXCLUDED",
                                    "如何验证恰好二十个字符的昵称被拒绝？"),
                            "我让校验器从第二十个字符起就报错",
                            new Answer(
                                    "我允许昵称长度等于二十个字符",
                                    "INCLUSIVE",
                                    "TEST_INCLUDED",
                                    "如何验证恰好二十个字符的昵称能保存？"),
                            unknown("我负责校验昵称长度", "长度等于二十个字符时允许保存吗？")),
                    new Family(
                            "version-schema",
                            "VERSION",
                            "账单",
                            "解析",
                            "线上格式",
                            "你负责的账单解析器在线上使用什么格式？",
                            new Answer(
                                    "我在线上仍按旧版格式解析账单", "OLD", "CHECK_LEGACY", "旧版格式如何兼容历史账单中的缺失字段？"),
                            "我针对线上账单保留了升级前的解析格式",
                            new Answer(
                                    "我已在线上切换到新版账单格式",
                                    "NEW",
                                    "CHECK_MIGRATION",
                                    "如何验证格式迁移前后账单金额一致？"),
                            unknown("我负责线上账单的字段解析", "线上账单解析采用新格式还是旧格式？")),
                    new Family(
                            "version-client",
                            "VERSION",
                            "移动端",
                            "推送接入",
                            "正式发布",
                            "你负责的正式版客户端接入了哪版推送组件？",
                            new Answer(
                                    "我在正式发布时接入了新版推送组件",
                                    "NEW",
                                    "CHECK_MIGRATION",
                                    "切换到新版组件后如何验证原有订阅已迁移？"),
                            "我随正式版上线了升级后的推送组件",
                            new Answer(
                                    "我在正式版继续使用旧版推送组件",
                                    "OLD",
                                    "CHECK_LEGACY",
                                    "旧版组件如何兼容服务端新增的消息字段？"),
                            unknown("我负责正式版的推送接入", "正式版实际接入的是哪一版推送组件？")));

    private static Stream<Arguments> cases() {
        return FAMILIES.stream()
                .flatMap(
                        family ->
                                family.variants().entrySet().stream()
                                        .map(
                                                v ->
                                                        Arguments.of(
                                                                family.id(),
                                                                v.getKey(),
                                                                family,
                                                                v.getValue())));
    }

    @BeforeEach
    void configureModel() {
        when(client.configuration())
                .thenReturn(new ToolCallingChatClient.Config("fact-planning", "disabled", "v1"));
    }

    @ParameterizedTest(name = "{0}/{1}")
    @MethodSource("cases")
    void plansFromCheckedFacts(String familyId, String variant, Family family, Answer answer)
            throws Exception {
        String session = open(family);
        when(client.complete(any()))
                .thenReturn(action(family, answer, answer.quote(), false))
                .thenAnswer(
                        invocation -> {
                            // 受控生成优先选择关系特有的追问。目标来自线上提示，不将预标喂给 FINAL。
                            var candidates = plan(invocation.getArgument(0)).path("candidates");
                            String chosen =
                                    candidates.propertyNames().stream()
                                            .filter(id -> !"VERIFY_EVIDENCE".equals(id))
                                            .findFirst()
                                            .orElseThrow();
                            return review(answer, chosen, "EVIDENCE");
                        });
        var run = answer(session, 1, answer.quote());
        var saved = sessions.findById(owner, session).orElseThrow();
        var view = request("/sessions/" + session, null);
        var evaluations = saved.agent().evaluations();
        var goals = evaluations.isEmpty() ? null : evaluations.getFirst().followUpGoals();
        String selected = goals == null ? null : goals.selectedGoalId();
        var expectedFact =
                new InterviewFollowUpGoals.Goal(
                        "FACT_" + family.relation(),
                        family.subject(),
                        answer.value().equals("UNKNOWN")
                                ? InterviewFollowUpGoals.Status.OPEN
                                : InterviewFollowUpGoals.Status.CLARIFIED,
                        1,
                        answer.quote(),
                        String.join("｜", family.stage(), family.condition(), answer.value()));
        boolean factsOk = goals != null && goals.goals().contains(expectedFact);
        var turns = view.path("turns");
        boolean questionOk =
                !turns.isEmpty()
                        && answer.question()
                                .equals(turns.path(turns.size() - 1).path("content").asString());
        ROWS.add(
                new Result(
                        familyId, variant, "tuned", run.status(), selected, factsOk, questionOk));

        assertThat(run.status()).as("Worker error = %s", run.error()).isEqualTo("SUCCEEDED");
        assertThat(run.attempts()).isEqualTo(2);
        assertThat(run.repairs()).isZero();
        assertThat(view.path("turnCount").asInt()).isEqualTo(2);
        assertThat(questionOk).as("公开会话保留本轮问句").isTrue();
        assertThat(evaluations).hasSize(1);
        assertThat(selected).isEqualTo(answer.target());
        assertThat(goals.goals()).contains(expectedFact);
        var detail = evaluations.getFirst().assessment().detail();
        assertThat(detail.evidence())
                .singleElement()
                .satisfies(
                        evidence -> {
                            assertThat(evidence.sourceId()).isEqualTo(session + ":answer:1");
                            assertThat(evidence.quote()).isEqualTo(answer.quote());
                        });
        var requests = ArgumentCaptor.forClass(ToolCallingChatClient.Request.class);
        verify(client, times(4)).complete(requests.capture());
        var last = requests.getAllValues().getLast();
        assertThat(last.toolsAllowed()).isFalse();
        assertThat(last.messages().getLast().path("content").asString())
                .contains("factPlan=", answer.target(), "approvedClaims");
        var plan = plan(last);
        assertThat(plan.path("evidenceId").asString()).isEqualTo("E1");
        assertThat(plan.path("routing").asString()).isEqualTo("CHOICE");
        assertThat(plan.path("followUpBudget").asInt()).isEqualTo(2);
        var candidates = plan.path("candidates").propertyNames();
        if (answer.value().equals("UNKNOWN"))
            assertThat(candidates).containsExactly("CLARIFY_FACT");
        else assertThat(candidates).containsExactlyInAnyOrder(answer.target(), "VERIFY_EVIDENCE");
    }

    private JsonNode plan(ToolCallingChatClient.Request request) {
        var prompt = request.messages().getLast().path("content").asString();
        int start = prompt.lastIndexOf("factPlan=");
        assertThat(start).isNotNegative();
        return objectMapper.readTree(prompt.substring(start + "factPlan=".length()));
    }

    @Test
    void repairsUnlocatableFactWithoutChangingTheCheckedClaim() throws Exception {
        String session = open(ACK);
        var a = ACK.original();
        when(client.complete(any()))
                .thenReturn(
                        action(ACK, a, "回答中不存在的顺序", false),
                        action(ACK, a, a.quote(), false),
                        review(a, a.target(), "EVIDENCE"));
        var run = answer(session, 1, a.quote());
        assertThat(run.status()).as("Worker error = %s", run.error()).isEqualTo("SUCCEEDED");
        assertThat(run.attempts()).isEqualTo(3);
        var evaluation =
                sessions.findById(owner, session).orElseThrow().agent().evaluations().getFirst();
        assertThat(evaluation.followUpGoals().selectedGoalId()).isEqualTo(a.target());
        assertThat(evaluation.assessment().detail().evidence().getFirst().quote())
                .isEqualTo(a.quote());
    }

    @ParameterizedTest
    @ValueSource(strings = {"result", "agentDecision"})
    void uniqueMisplacedTargetIsValidatedBeforeBeingCommitted(String level) throws Exception {
        String session = open(ACK);
        var a = ACK.original();
        var envelope =
                (tools.jackson.databind.node.ObjectNode)
                        objectMapper.readTree(
                                review(a, a.target(), "EVIDENCE")
                                        .message()
                                        .path("content")
                                        .asString());
        var section =
                level.equals("result")
                        ? envelope.path("result")
                        : envelope.at("/result/agentDecision");
        ((tools.jackson.databind.node.ObjectNode) section)
                .set("targetId", envelope.remove("targetId"));
        when(client.complete(any()))
                .thenReturn(action(ACK, a, a.quote(), false), reply(envelope.toString()));
        var run = answer(session, 1, a.quote());
        assertThat(run.status()).isEqualTo("SUCCEEDED");
        assertThat(run.attempts()).isEqualTo(2);
        assertThat(run.repairs()).isZero();
        var saved =
                sessions.findById(owner, session).orElseThrow().agent().evaluations().getFirst();
        assertThat(saved.followUpGoals().selectedGoalId()).isEqualTo(a.target());
        assertThat(saved.assessment().detail().evidence().getFirst().quote()).isEqualTo(a.quote());
    }

    @ParameterizedTest
    @ValueSource(booleans = {true, false})
    void reversedTargetRequiresRepairAndCannotPartiallyCommit(boolean corrected) throws Exception {
        String session = open(ACK);
        var before = sessions.findById(owner, session).orElseThrow();
        var a = ACK.original();
        var wrong = review(a, ACK.reversed().target(), "EVIDENCE");
        when(client.complete(any()))
                .thenReturn(
                        action(ACK, a, a.quote(), false),
                        wrong,
                        corrected ? review(a, a.target(), "EVIDENCE") : wrong);
        var run = answer(session, 1, a.quote());
        assertThat(run.attempts()).isEqualTo(3);
        assertThat(run.repairs()).isEqualTo(1);
        var requests = ArgumentCaptor.forClass(ToolCallingChatClient.Request.class);
        verify(client, times(5)).complete(requests.capture());
        var retry = requests.getAllValues().getLast();
        assertThat(retry.toolsAllowed()).isFalse();
        assertThat(retry.messages().getLast().path("content").asString())
                .contains("\"path\":\"targetId\"", a.target(), "VERIFY_EVIDENCE");
        var after = sessions.findById(owner, session).orElseThrow();
        if (corrected) {
            assertThat(run.status()).isEqualTo("SUCCEEDED");
            assertThat(after.agent().evaluations()).hasSize(1);
            assertThat(after.agent().evaluations().getFirst().followUpGoals().selectedGoalId())
                    .isEqualTo(a.target());
        } else {
            assertThat(run.status()).isEqualTo("FAILED");
            assertThat(run.error()).isEqualTo("MODEL_OUTPUT_INVALID");
            assertThat(after).isEqualTo(before);
        }
    }

    @ParameterizedTest
    @ValueSource(strings = {"correction", "conflict", "unknown-again", "same-fact"})
    void replansWithoutRepeatingTheTargetOrRewritingRoundOne(String change) throws Exception {
        String session = open(ACK);
        var first =
                switch (change) {
                    case "correction", "conflict" -> ACK.reversed();
                    case "unknown-again" -> ACK.insufficient();
                    default -> ACK.original();
                };
        var second =
                switch (change) {
                    case "correction" -> ACK.original().reword("刚才说反了，我实际在订单提交后才 ACK");
                    case "conflict" ->
                            new Answer(
                                    ACK.original().quote(),
                                    "AFTER",
                                    "CLARIFY_CONFLICT",
                                    "刚才说先确认，现在说先提交，实际采用哪一种顺序？");
                    case "unknown-again" ->
                            new Answer(
                                    "我只负责保存消息编号，具体顺序不清楚",
                                    "UNKNOWN",
                                    "VERIFY_EVIDENCE",
                                    "可以查哪一段消费日志核实实际执行顺序？");
                    default ->
                            new Answer(
                                    ACK.paraphrase(),
                                    first.value(),
                                    "VERIFY_EVIDENCE",
                                    "你用什么记录验证订单提交和消息确认的顺序？");
                };
        when(client.complete(any()))
                .thenReturn(
                        action(ACK, first, first.quote(), false),
                        review(first, first.target(), "EVIDENCE"),
                        action(ACK, second, second.quote(), change.equals("correction")),
                        review(second, second.target(), "COUNTEREXAMPLE"));
        assertThat(answer(session, 1, first.quote()).status()).isEqualTo("SUCCEEDED");
        var original =
                sessions.findById(owner, session).orElseThrow().agent().evaluations().getFirst();
        assertThat(original.followUpGoals().selectedGoalId()).isEqualTo(first.target());
        var run = answer(session, 2, second.quote());
        assertThat(run.status()).as("Worker error = %s", run.error()).isEqualTo("SUCCEEDED");
        var evaluations = sessions.findById(owner, session).orElseThrow().agent().evaluations();
        assertThat(evaluations).hasSize(2);
        assertThat(evaluations.getFirst()).isEqualTo(original);
        assertThat(evaluations.getLast().followUpGoals().selectedGoalId())
                .isEqualTo(second.target());
        var expectedStatus =
                switch (change) {
                    case "conflict" -> InterviewFollowUpGoals.Status.DISPUTED;
                    case "unknown-again" -> InterviewFollowUpGoals.Status.OPEN;
                    default -> InterviewFollowUpGoals.Status.CLARIFIED;
                };
        assertThat(evaluations.getLast().followUpGoals().goals())
                .filteredOn(goal -> "FACT_ORDER".equals(goal.id()))
                .singleElement()
                .satisfies(goal -> assertThat(goal.status()).isEqualTo(expectedStatus));
        var evidence = evaluations.getLast().assessment().detail().evidence().getFirst();
        assertThat(evidence.sourceId()).isEqualTo(session + ":answer:2");
        assertThat(evidence.quote()).isEqualTo(second.quote());
    }

    @ParameterizedTest
    @ValueSource(strings = {"unrelated", "FORCED_ADVANCE", "CHOICE"})
    void advanceDoesNotReuseAnOldTargetEvenWhenFollowUpIsStillAllowed(String routing)
            throws Exception {
        // 综合面试 6 轮覆盖 5 项能力，第二轮必须换题。9 轮场次此时仍允许追问。
        boolean unrelatedAnswer = routing.equals("unrelated");
        String session = open(ACK, routing.equals("CHOICE") ? 9 : 6);
        var first = ACK.original();
        String second = unrelatedAnswer ? "我用订单号唯一约束避免重复写入" : "订单提交之后才确认消息，我用订单号唯一约束避免重复写入";
        var next = sessions.findById(owner, session).orElseThrow().agent().plan().get(1).id();
        var unrelated =
                reply(
                        """
                        {"version":"phased-v2","phase":"ACTION","action":"COMPLETE",
                         "reason":"只说明去重手段","fact":null,
                         "checks":[{"dimension":"RESPONSIBILITY","claim":"本人用订单号去重",
                                    "status":"SUPPORTED","evidence":[{"evidenceId":"E1","quote":"%s"}]}]}
                        """
                                .formatted(second));
        var advance =
                reply(
                        """
                        {"version":"phased-v2","phase":"FINAL","result":{
                         "claimIds":["C1"],"feedback":"已说明去重方法。",
                         "agentDecision":{"level":"PARTIAL","evidence":"%s","gap":"缺少验证记录",
                           "action":"ADVANCE","nextCompetencyId":"%s","probe":"OPENING",
                           "reason":"转向未考察的能力","practice":"补充验证记录","intent":"核实排查过程",
                           "focus":{"dimension":"RESPONSIBILITY","scenario":"CURRENT",
                                    "claimToVerify":"本人负责的排查环节","expectedEvidence":"排查记录"}},
                         "nextQuestion":"你如何定位一次线上问题的根因？"}}
                        """
                                .formatted(second, next));
        when(client.complete(any()))
                .thenReturn(
                        action(ACK, first, first.quote(), false),
                        review(first, first.target(), "EVIDENCE"),
                        unrelatedAnswer
                                ? unrelated
                                : action(ACK, first.reword(second), second, false),
                        advance);
        assertThat(answer(session, 1, first.quote()).status()).isEqualTo("SUCCEEDED");
        var run = answer(session, 2, second);
        assertThat(run.status()).as("Worker error = %s", run.error()).isEqualTo("SUCCEEDED");
        var agent = sessions.findById(owner, session).orElseThrow().agent();
        assertThat(agent.activeCompetencyId()).isEqualTo(next);
        assertThat(agent.evaluations()).hasSize(2);
        assertThat(agent.evaluations().getFirst().followUpGoals().selectedGoalId())
                .isEqualTo(first.target());
        var goals = agent.evaluations().getLast().followUpGoals();
        var requests = ArgumentCaptor.forClass(ToolCallingChatClient.Request.class);
        verify(client, times(6)).complete(requests.capture());
        var last = requests.getAllValues().getLast();
        if (unrelatedAnswer) {
            assertThat(goals).isNull();
            assertThat(last.messages().getLast().path("content").asString())
                    .doesNotContain("factPlan=");
        } else {
            assertThat(goals.selectedGoalId()).isNull();
            assertThat(goals.goals())
                    .singleElement()
                    .satisfies(g -> assertThat(g.quote()).isEqualTo(second));
            var plan = objectMapper.readTree(run.checkpoint()).path("factPlan");
            assertThat(plan.path("routing").asString()).isEqualTo(routing);
            assertThat(plan.path("candidates").isEmpty())
                    .isEqualTo(routing.equals("FORCED_ADVANCE"));
            if (routing.equals("FORCED_ADVANCE")) {
                assertThat(last.messages().getFirst().path("content").asString())
                        .doesNotContain("\"targetId\":");
                assertThat(last.messages().getLast().path("content").asString())
                        .contains("省略 targetId")
                        .doesNotContain("factPlan=", "\"targetId\":");
            } else {
                assertThat(plan(last)).isEqualTo(plan);
            }
        }
    }

    private String open(Family family) throws Exception {
        // 综合面试 9 轮覆盖 7 项能力，保留 2 次追问预算，让改口与连续未知走真实路由。
        return open(family, 9);
    }

    private String open(Family family, int rounds) throws Exception {
        when(client.complete(any()))
                .thenReturn(
                        reply(
                                """
                                {"version":"phased-v2","phase":"ACTION","action":"COMPLETE",
                                 "reason":"开场","checks":[]}
                                """),
                        reply(
                                """
                                {"version":"phased-v2","phase":"FINAL","result":{
                                  "question":"%s","questionCompetencyId":"experience"}}
                                """
                                        .formatted(family.opening())));
        var response =
                request(
                        "/start-commands",
                        Map.of(
                                "requestId",
                                "fact-start",
                                "configuration",
                                Map.of("targetRole", "Java 后端", "totalRounds", rounds)));
        String id = response.path("runId").asString();
        runSuccessfully(id);
        return store.get(owner, id).sessionId();
    }

    private InterviewRunStore.Row answer(String session, int turn, String quote) throws Exception {
        var response =
                request(
                        "/sessions/" + session + "/answer-commands",
                        Map.of(
                                "requestId",
                                "fact-answer-" + turn,
                                "expectedTurn",
                                turn,
                                "answer",
                                quote + "。"));
        String id = response.path("runId").asString();
        run(id);
        return store.get(owner, id);
    }

    private JsonNode request(String path, Object body) throws Exception {
        var request =
                HttpRequest.newBuilder(
                                URI.create("http://127.0.0.1:" + port + "/api/interviews" + path))
                        .timeout(Duration.ofSeconds(15))
                        .header("Authorization", "Bearer " + token);
        if (body != null)
            request.header("Content-Type", "application/json")
                    .POST(
                            HttpRequest.BodyPublishers.ofString(
                                    objectMapper.writeValueAsString(body)));
        var response = HTTP.send(request.build(), HttpResponse.BodyHandlers.ofString());
        assertThat(response.statusCode()).as(path).isEqualTo(body == null ? 200 : 202);
        return objectMapper.readTree(response.body()).path("data");
    }

    private ToolCallingChatClient.Response action(
            Family family, Answer answer, String factQuote, boolean correction) {
        return reply(
                """
                {"version":"phased-v2","phase":"ACTION","action":"COMPLETE","reason":"核对本轮自述",
                 "checks":[{"dimension":"RESPONSIBILITY","claim":"候选人自述：%s。","status":"SUPPORTED",
                            "evidence":[{"evidenceId":"E1","quote":"%s"}]}],
                 "fact":{"relation":"%s","subject":"%s","stage":"%s","condition":"%s",
                         "value":"%s","evidenceId":"E1","quote":"%s","correction":%s}}
                """
                        .formatted(
                                answer.quote(),
                                answer.quote(),
                                family.relation(),
                                family.subject(),
                                family.stage(),
                                family.condition(),
                                answer.value(),
                                factQuote,
                                correction));
    }

    private ToolCallingChatClient.Response review(Answer answer, String target, String probe) {
        return reply(
                """
                {"version":"phased-v2","phase":"FINAL","targetId":"%s","result":{
                  "claimIds":["C1"],"feedback":"已说明本人工作，仍需补充验证依据。",
                  "agentDecision":{"level":"PARTIAL","evidence":"%s","gap":"缺少验证依据",
                    "action":"FOLLOW_UP","nextCompetencyId":"experience","probe":"%s",
                    "reason":"需要核对实际做法","practice":"补充验证记录","intent":"核实具体行为",
                    "focus":{"dimension":"RESPONSIBILITY","scenario":"CURRENT",
                             "claimToVerify":"%s","expectedEvidence":"验证记录"}},
                  "nextQuestion":"%s"}}
                """
                        .formatted(
                                target, answer.quote(), probe, answer.quote(), answer.question()));
    }

    private ToolCallingChatClient.Response reply(String content) {
        return new ToolCallingChatClient.Response(
                objectMapper.createObjectNode().put("role", "assistant").put("content", content),
                "stop",
                new ModelUsage(ModelUsage.Status.REPORTED, 50L, 30L, 80L));
    }

    // 仅导出开发集预标、受控链路状态和实际目标，不保存回答、会话或账户信息。
    private record Result(
            String family,
            String variant,
            String version,
            String status,
            String target,
            boolean factsOk,
            boolean questionOk) {}

    private static final ConcurrentLinkedQueue<Result> ROWS = new ConcurrentLinkedQueue<>();

    @AfterAll
    static void exportControlledResults() throws Exception {
        HTTP.close();
        String option = System.getProperty("factPlanning.export", "");
        if (option.isBlank()) return;
        Path build = Path.of(System.getProperty("zhizhida.build.directory", "target")).toRealPath();
        Path output =
                option.equals("true")
                        ? build.resolve("fact-planning-controlled.json")
                        : Path.of(option);
        assertThat(output.getParent().toRealPath()).isEqualTo(build);
        var plan =
                FAMILIES.stream()
                        .map(
                                f -> {
                                    var targets = new java.util.TreeMap<String, String>();
                                    f.variants()
                                            .forEach(
                                                    (name, answer) ->
                                                            targets.put(name, answer.target()));
                                    return Map.of(
                                            "family", f.id(), "split", "dev", "targets", targets);
                                })
                        .toList();
        Files.writeString(
                output,
                new JsonMapper()
                        .writeValueAsString(
                                Map.of("kind", "controlled", "plan", plan, "rows", ROWS)));
    }
}
