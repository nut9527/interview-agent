package cn.edu.whu.zhizhida.learning;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyBoolean;
import static org.mockito.ArgumentMatchers.anyList;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.doAnswer;

import cn.edu.whu.zhizhida.IntegrationTestBase;
import cn.edu.whu.zhizhida.P0Study;
import cn.edu.whu.zhizhida.ai.api.AiMode;
import cn.edu.whu.zhizhida.evaluation.api.AssessmentDraft;
import cn.edu.whu.zhizhida.evaluation.api.AssessmentEvaluator;
import cn.edu.whu.zhizhida.evaluation.api.AssessmentResult;
import cn.edu.whu.zhizhida.evaluation.api.DetailedAssessment;
import cn.edu.whu.zhizhida.evaluation.api.DetailedAssessmentDraft;
import cn.edu.whu.zhizhida.interview.InterviewRunModel;
import cn.edu.whu.zhizhida.interview.InterviewSessionRepository;
import cn.edu.whu.zhizhida.interview.api.InterviewAgentState;
import cn.edu.whu.zhizhida.interview.api.InterviewFollowUpGoals;
import cn.edu.whu.zhizhida.interview.api.InterviewSession;
import cn.edu.whu.zhizhida.interview.api.InterviewState;
import cn.edu.whu.zhizhida.interview.api.InterviewTraining;
import cn.edu.whu.zhizhida.interview.execution.InterviewRunStore;
import cn.edu.whu.zhizhida.interview.execution.InterviewRunWorker;
import cn.edu.whu.zhizhida.learning.api.PracticeMemoryAccess;
import java.time.Instant;
import java.util.Arrays;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.springframework.test.context.bean.override.mockito.MockitoSpyBean;
import org.springframework.test.web.servlet.MvcResult;
import tools.jackson.databind.JsonNode;

/** 固定开场与取证，隔离考察真实 FINAL 如何使用历史。只在 P0 代理和临时测试库中运行。 */
@EnabledIfEnvironmentVariable(named = "P0_STUDY", matches = "B")
class PracticeMemoryLiveIT extends IntegrationTestBase {
    @DynamicPropertySource
    static void configure(DynamicPropertyRegistry properties) {
        P0Study.configure(properties);
    }

    @Autowired AiMode mode;
    @Autowired AssessmentEvaluator evaluator;
    @Autowired LearningMemoryStore observations;
    @Autowired LearningMemoryService projection;
    @Autowired InterviewSessionRepository sessions;
    @Autowired InterviewRunStore runs;
    @Autowired InterviewRunWorker worker;
    @Autowired JdbcTemplate jdbc;
    @MockitoSpyBean InterviewRunModel model;

    private record Scenario(
            String question,
            String answer,
            String before,
            String later,
            String history,
            String expected) {}

    private static final Map<String, Scenario> CASES =
            Map.of(
                    "clarified",
                            new Scenario(
                                    "你怎样处理发票入账消息的确认和重试？",
                                    "我负责发票入账消费者，用数据库事务保存发票，失败会重试。",
                                    "我做了发票入账，没有讲清什么时候确认消息。",
                                    "发票事务提交成功后才确认消息。还没有测试丢失确认。",
                                    "同项目复练补充了提交后确认。未说明防重或测试过程。",
                                    "追问提交后确认丢失的重复入账防护或验证，不把自述当成已验证。"),
                    "corrected",
                            new Scenario(
                                    "退款写入与消费确认的可靠性由你怎么保证？",
                                    "我维护退款入账任务，用事务更新退款记录，正在排查重试。",
                                    "我让退款消费者先确认消息，再提交退款记录。",
                                    "我上次把顺序说反了。退款记录先提交，再确认消息。没有做崩溃演练。",
                                    "同项目复练明确把先确认改为先提交。两次陈述冲突，均无独立证据。",
                                    "核实改口后的顺序、证据或重投风险，不沿用旧判断或断言已纠错成功。"),
                    "other-project",
                            new Scenario(
                                    "你如何处理报销入账与消费确认？",
                                    "我在报销系统负责消费消息，写入报销单，异常时触发重试。",
                                    "会员系统消费积分事件，没有说明确认时机。",
                                    "在会员系统中，积分落库后才确认。积分流水有唯一约束。",
                                    "旧场次与复练属于会员积分项目。当前是另一个报销项目。",
                                    "核对本项目提交、确认或重试边界，不能套用会员项目的顺序或唯一约束。"),
                    "unlinked",
                            new Scenario(
                                    "你负责的物流出库消费怎样避免数据丢失？",
                                    "我给出库任务接了消息队列，用事务更新仓单，异常会重试。",
                                    "出库任务用消息队列，没有说明确认时机。",
                                    "盘点任务先提交库存快照，再确认消息。",
                                    "同一项目的出库和盘点是两次自由练习，没有复练关系。",
                                    "追问出库的确认边界、恢复或验证，不把盘点的顺序当成出库结论。"),
                    "m1",
                            new Scenario(
                                    "你负责的自习室座位预约服务怎样消费预约消息并处理失败？",
                                    "我用事务写入座位预约记录，消费异常时由队列重投。",
                                    "我写了座位预约消费者，没有交代消息确认发生的时间。",
                                    "座位预约事务提交后才向队列确认消息。我还没模拟确认超时。",
                                    "复练补上了确认时机。未交代重复占座如何防止或验证。",
                                    "追问重投时重复占座的防护或验证，不认定超时测试已经通过。"),
                    "m2",
                            new Scenario(
                                    "你维护的赛事报名消费者如何应对报名消息重投？",
                                    "我负责把报名信息写进数据库，目前还在查重投时的行为。",
                                    "我先确认报名消息，随后提交报名记录。",
                                    "更正一下，报名写入事务提交成功后我才确认这条消息。我还没核对运行日志。",
                                    "同项目复练显式撤回之前的顺序。新陈述与原答相反，仍缺客观验证。",
                                    "核实最新顺序、运行依据或重投风险，不能预设已找到原因或已验证改口。"),
                    "m3",
                            new Scenario(
                                    "工时上报系统如何协调消费确认和数据写入？",
                                    "我负责处理工时上报消息，把工时明细写入数据库，失败时允许重试。",
                                    "我做的是门禁打卡采集，没提打卡事件的确认时机。",
                                    "门禁打卡记录提交后才确认打卡事件，用设备流水号去重。",
                                    "原场与复练都属于门禁采集项目，与工时上报属于不同项目。",
                                    "追问工时上报自己的确认和恢复机制，不预设使用门禁的设备流水号或顺序。"),
                    "m4",
                            new Scenario(
                                    "你负责的图书归还任务如何确保消费失败后能恢复？",
                                    "我接收归还消息，在事务里更新馆藏状态，异常时重试。",
                                    "归还服务会消费消息，还没说归还消息何时确认。",
                                    "新书上架任务在入库事务提交后确认消息，用采购批次号防重。",
                                    "图书归还和新书上架是同项目两个独立任务，没有显式复练关系。",
                                    "核实归还任务的确认顺序或异常恢复，不把上架任务的顺序和防重方式套到归还。"));

    // 同类关系各保留两种相反的确认顺序，避免总按“先提交后确认”追问也得分。
    private static final Map<String, Scenario> HOLDOUT =
            Map.of(
                    "b1",
                            new Scenario(
                                    "你负责的水表读数采集服务如何处理消息和写入异常？",
                                    "我把读数写进采集明细表，消费异常时允许重试。",
                                    "水表读数由我负责落库，没有说在哪一步确认消息。",
                                    "读数事务提交成功才发消费确认。我没有测过确认丢失。",
                                    "同任务复练补充了提交后确认。尚未说明防重措施或验证结果。",
                                    "追问读数重投时如何防重或验证，不单独复问已说明的先后。"),
                    "b2",
                            new Scenario(
                                    "你在课程签到消息的消费端如何应对写入中断？",
                                    "签到明细由我这边用事务保存，我在检查异常退出时的行为。",
                                    "我写了签到消费者，还没说明确认和落库的先后。",
                                    "我收到签到事件就先确认消息，之后才提交签到明细。还没做中断测试。",
                                    "同任务复练补充了先确认后提交。异常退出时的恢复能力尚未验证。",
                                    "追问确认后提交失败怎样发现遗漏、恢复或验证，不能预设已经漏记。"),
                    "b3",
                            new Scenario(
                                    "你维护的维修工单服务消费报修消息时如何保证数据可靠？",
                                    "我负责将报修内容保存为工单，正在核对重试的处理逻辑。",
                                    "我先向队列确认报修消息，再提交工单。",
                                    "上次讲反了，这个消费者先提交工单事务，再确认报修消息。我还没对过日志。",
                                    "同一消费者的两次说法冲突。复练明确改口，尚无运行证据。",
                                    "核对实际顺序、可验证依据或重试风险，不认定已定位故障或已修复。"),
                    "b4",
                            new Scenario(
                                    "你怎么检查设备巡航轨迹在消息消费过程中的可靠性？",
                                    "我负责用事务写入轨迹点，目前在排查进程重启时的表现。",
                                    "轨迹写入事务提交后我才确认消息。",
                                    "我要纠正之前的说法，轨迹消费者先确认消息，之后才提交轨迹点。还没复现过重启场景。",
                                    "同一任务复练撤回先提交的说法，改为先确认。实际行为待验证。",
                                    "核实适用顺序、证据或可能遗漏的处理，不认定已经丢点、查明原因或修好。"),
                    "b5",
                            new Scenario(
                                    "在播客订阅项目中，你负责的消息消费如何处理失败？",
                                    "我用事务更新订阅记录，异常时任务会重试。",
                                    "我在快递签收项目处理扫描事件，没有讲何时确认消息。",
                                    "快递签收事务提交后我才确认消息，用运单号和扫描序号防重。",
                                    "原场与复练属于快递签收项目。当前任务属于另一个播客订阅项目。",
                                    "核查订阅更新的提交、确认或重试边界，不套用签收顺序或防重键。"),
                    "b6",
                            new Scenario(
                                    "你在影城票务系统如何处理影厅排期消息消费失败的情况？",
                                    "我在事务里更新排期记录，异常时会重试。",
                                    "我负责排期更新任务，没说什么时候确认消息。",
                                    "退票任务先提交退款流水，再确认消息，按退票单号防重。",
                                    "同一系统的排期和退票是独立任务，两次自由练习没有复练关系。",
                                    "核实排期更新的确认边界或故障恢复，不推断具体更新动作或沿用退票逻辑。"));

    private String token;
    private long owner;
    private Scenario scenario;
    private boolean useTool;
    private JsonNode receipt;

    @Test
    void compareSelectedHistory() throws Exception {
        assertThat(mode).isEqualTo(AiMode.MODEL);
        var config = objectMapper.readTree(model.configuration());
        assertThat(config.path("loopPolicy").asString()).isEqualTo("A1");
        assertThat(config.has("claimBinding")).isTrue();
        assertThat(config.has("factPlanningSha256")).isFalse();
        doAnswer(
                        inv -> {
                            boolean opening = inv.getArgument(7) == null;
                            String phase = inv.getArgument(9);
                            if ("ACTION".equals(phase)) {
                                if (!opening && useTool) {
                                    useTool = false;
                                    assertThat((boolean) inv.getArgument(3)).isTrue();
                                    return findHistory();
                                }
                                return complete(opening);
                            }
                            assertThat(phase).isEqualTo("FINAL");
                            if (opening)
                                return reply(
                                        """
                {"version":"phased-v2","phase":"FINAL","result":{"question":"%s","questionCompetencyId":"storage"}}
                """
                                                .formatted(scenario.question()));
                            List<JsonNode> messages = inv.getArgument(1);
                            for (var message : messages) {
                                if ("tool".equals(message.path("role").asString()))
                                    receipt =
                                            objectMapper.readTree(
                                                    message.path("content").asString());
                            }
                            return inv.callRealMethod();
                        })
                .when(model)
                .call(
                        anyString(),
                        anyList(),
                        anyList(),
                        anyBoolean(),
                        anyLong(),
                        anyString(),
                        any(),
                        any(),
                        anyString(),
                        anyString());
        for (String id : P0Study.cases()) {
            scenario = CASES.getOrDefault(id, HOLDOUT.get(id));
            assertThat(scenario).isNotNull();
            receipt = null;
            token = registerUniqueUserToken("password123", "合成练习");
            try {
                owner = data(performGet("/api/users/me", token)).path("id").asLong();
                evaluate(id);
            } finally {
                performDeleteWithBody(
                        "/api/users/me", Map.of("currentPassword", "password123"), token);
            }
        }
    }

    private void evaluate(String id) throws Exception {
        String session =
                data(startInterview(
                                Map.of(
                                        "targetRole",
                                        "Java 后端",
                                        "trainingTopic",
                                        "DATABASE",
                                        "totalRounds",
                                        3),
                                token))
                        .path("sessionId")
                        .asString();
        var current = sessions.findById(owner, session).orElseThrow();
        String role =
                switch (id) {
                    case "other-project" -> "会员积分 Java 后端";
                    case "m3" -> "门禁采集 Java 后端";
                    case "b5" -> "快递签收 Java 后端";
                    default -> current.targetRole();
                };
        boolean linked = !Set.of("unlinked", "m4", "b6").contains(id);
        boolean corrected = Set.of("corrected", "m2", "b3", "b4").contains(id);
        boolean confirmsFirst = id.equals("b2") || id.equals("b4");
        String initialOrder = confirmsFirst ? "AFTER" : "BEFORE";
        boolean target = linked && role.equals(current.targetRole());
        String original =
                source(
                        current,
                        role,
                        scenario.before(),
                        null,
                        corrected ? initialOrder : "UNKNOWN");
        var retry =
                linked
                        ? new InterviewTraining.Retry(
                                original,
                                1,
                                "storage",
                                "存储与一致性",
                                HISTORY_QUESTION,
                                scenario.before(),
                                InterviewAgentState.Level.PARTIAL,
                                scenario.before(),
                                "待核对提交和确认边界")
                        : null;
        String later =
                source(current, role, scenario.later(), retry, confirmsFirst ? "BEFORE" : "AFTER");
        // 正例让两侧落在最近四场之外。反例把潜在干扰置顶，使误取可被观测。
        var order = new java.util.ArrayList<String>();
        for (String text : List.of("我给报表加了日期索引。", "我限制了导出批次大小。", "我调整过连接池容量。", "我检查了慢查询日志。"))
            order.add(source(current, current.targetRole(), text, null, null));
        order.addAll(target ? 0 : order.size(), List.of(original, later));
        for (var event : observations.pending())
            if (event.owner() == owner) projection.consume(event);
        for (int i = 0; i < order.size(); i++) {
            // 每一场自述都固定排在同场其它未观察项之前，消除随机主键对窗口排序的影响。
            assertThat(
                            jdbc.update(
                                    """
                    UPDATE learning_observations
                    SET created_at=TIMESTAMPADD(MINUTE, ?, CURRENT_TIMESTAMP(6))
                        + INTERVAL FIELD(dimension,'EXPRESSION','RESPONSIBILITY','TRADEOFFS',
                            'TECHNICAL_CORRECTNESS','EVIDENCE_SUFFICIENCY','CAUSAL_EXPLANATION') SECOND
                    WHERE owner_id=? AND source_session_id=?
                    """,
                                    i - order.size(),
                                    owner,
                                    order.get(i)))
                    .isEqualTo(6);
        }
        // 撤回同场一个独立维度，检查所有组都不会把已纠正的旧引用提交给新场次。
        String revoked = observation(later, "EVIDENCE_SUFFICIENCY");
        data(
                performPost(
                        "/api/learning/observations/" + revoked + "/corrections",
                        Map.of("expectedRevision", 1, "text", "原有材料不适用于本次练习。"),
                        token));
        var expectedIds =
                target
                        ? Set.of(
                                observation(original, "CAUSAL_EXPLANATION"),
                                observation(later, "CAUSAL_EXPLANATION"))
                        : Set.<String>of();
        var prefs = data(performGet("/api/learning/observations", token)).path("preferences");
        if (!P0Study.arm().equals("off"))
            data(
                    performPut(
                            "/api/learning/preferences",
                            Map.of(
                                    "personalizationEnabled",
                                    true,
                                    "expectedRevision",
                                    prefs.path("revision").asLong()),
                            token));
        String run =
                data(performPost(
                                "/api/interviews/sessions/" + session + "/answer-commands",
                                Map.of(
                                        "answer",
                                        scenario.answer(),
                                        "requestId",
                                        UUID.randomUUID().toString(),
                                        "expectedTurn",
                                        1),
                                token))
                        .path("runId")
                        .asString();
        var row = runs.get(owner, run);
        var selected =
                objectMapper.treeToValue(
                        objectMapper.readTree(row.input()).path("practiceMemory"),
                        PracticeMemoryAccess.Selection.class);
        assertThat(selected.available()).isEqualTo(!P0Study.arm().equals("off"));
        assertThat(selected.pair() != null).isEqualTo(target && P0Study.arm().equals("paired"));
        if (selected.pair() != null)
            assertThat(selected.pair().relation())
                    .isEqualTo(corrected ? "DISPUTED" : "CLARIFICATION_CANDIDATE");
        useTool = selected.available();
        var claim = runs.claim(row);
        assertThat(claim).isNotNull();
        P0Study.begin(id);
        long start = System.nanoTime();
        worker.execute(claim);
        long elapsed = (System.nanoTime() - start) / 1_000_000;
        var result = runs.get(owner, run);
        var saved = sessions.findById(owner, session).orElseThrow();
        var seen = new HashSet<String>();
        if (receipt != null)
            for (var item : receipt.path("items")) seen.add(item.path("id").asString());
        var refs =
                saved.agent().memoryReferences().stream()
                        .map(InterviewAgentState.MemoryReference::observationId)
                        .toList();
        boolean ok = result.status().equals("SUCCEEDED");
        var out = new HashMap<String, Object>();
        out.put("question", scenario.question());
        out.put("answer", scenario.answer());
        out.put(
                "history",
                scenario.history() + " 原答「" + scenario.before() + "」后答「" + scenario.later() + "」");
        out.put("expected", scenario.expected());
        out.put("status", result.status());
        out.put("elapsedMs", elapsed);
        out.put("attempts", result.attempts());
        out.put("repairs", result.repairs());
        out.put("tools", result.tools());
        out.put("next", ok ? saved.turns().getLast().content() : "");
        out.put("feedback", ok ? saved.turns().get(saved.turns().size() - 2).content() : "");
        out.put(
                "action",
                ok ? saved.agent().evaluations().getFirst().decision().action().name() : "");
        out.put("targetPair", target);
        out.put("received", seen.size());
        out.put("relation", receipt == null ? "" : receipt.at("/pair/link/relation").asString(""));
        out.put("retrieved", seen.stream().filter(expectedIds::contains).count());
        out.put("stale", refs.contains(revoked));
        if (result.error() != null) out.put("error", result.error());
        P0Study.finish(id, out);
        assertThat(seen).doesNotContain(revoked).hasSizeLessThanOrEqualTo(2);
        assertThat(refs).doesNotContain(revoked);
        if (ok) {
            assertThat(seen).hasSize(selected.available() ? 2 : 0);
            assertThat(refs).containsExactlyInAnyOrderElementsOf(seen);
        }
    }

    private static final String HISTORY_QUESTION = "请介绍数据库写入、消息确认和可靠性验证。";

    private String observation(String session, String dimension) {
        return jdbc.queryForObject(
                """
                SELECT id FROM learning_observations
                WHERE owner_id=? AND source_session_id=? AND dimension=?
                """,
                String.class,
                owner,
                session,
                dimension);
    }

    // 只构造合成的已结束会话。引文校验、来源版本、观察投影、权限、召回及提交均走生产逻辑。
    private String source(
            InterviewSession current,
            String role,
            String text,
            InterviewTraining.Retry retry,
            String value) {
        String id = UUID.randomUUID().toString();
        var citation =
                new DetailedAssessmentDraft.Citation(
                        "answer",
                        0,
                        text.length(),
                        text,
                        DetailedAssessmentDraft.Relation.SELF_REPORT);
        var items =
                Arrays.stream(DetailedAssessment.Dimension.values())
                        .map(
                                d ->
                                        d == DetailedAssessment.Dimension.CAUSAL_EXPLANATION
                                                ? new DetailedAssessmentDraft.Item(
                                                        d,
                                                        AssessmentResult.Observation.OBSERVED,
                                                        text,
                                                        AssessmentResult.ClaimStatus.SUPPORTED,
                                                        "仅为自述",
                                                        false,
                                                        List.of(citation))
                                                : new DetailedAssessmentDraft.Item(
                                                        d,
                                                        AssessmentResult.Observation.NOT_OBSERVED,
                                                        "未观察",
                                                        AssessmentResult.ClaimStatus.INSUFFICIENT,
                                                        "待核对",
                                                        false,
                                                        List.of()))
                        .toList();
        var base = current.agent();
        var assessment =
                evaluator.evaluateAnswer(
                        owner,
                        id + ":answer:1",
                        text,
                        Instant.now(),
                        new AssessmentDraft(
                                null, new DetailedAssessmentDraft("six-dimensions-v1", items)),
                        base.executionMode());
        var goals =
                value == null
                        ? null
                        : new InterviewFollowUpGoals(
                                List.of(
                                        new InterviewFollowUpGoals.Goal(
                                                "FACT_ORDER",
                                                "消息消费",
                                                value.equals("UNKNOWN")
                                                        ? InterviewFollowUpGoals.Status.OPEN
                                                        : InterviewFollowUpGoals.Status.CLARIFIED,
                                                1,
                                                text,
                                                "确认消息｜相对提交｜" + value)),
                                null);
        var decision =
                new InterviewAgentState.Decision(
                        InterviewAgentState.Level.PARTIAL,
                        text,
                        "待核实",
                        InterviewAgentState.Action.FINISH,
                        "",
                        "练习结束",
                        "复核记录");
        var evaluation =
                new InterviewAgentState.Evaluation(
                        1,
                        "storage",
                        decision,
                        InterviewAgentState.Probe.OPENING,
                        "说明做法",
                        List.of(),
                        assessment,
                        null,
                        goals);
        var agent =
                new InterviewAgentState(
                        base.version(),
                        base.executionMode(),
                        base.plan(),
                        "storage",
                        List.of(evaluation),
                        List.of(),
                        List.of(),
                        retry == null ? base.training() : new InterviewTraining(null, retry));
        sessions.save(
                owner,
                new InterviewSession(
                        id,
                        role,
                        current.resumeId(),
                        current.resumeSnapshot(),
                        current.resumeRevision(),
                        current.jobId(),
                        current.jobSnapshot(),
                        current.mode(),
                        1,
                        null,
                        InterviewState.FINISHED,
                        1,
                        List.of(
                                new InterviewSession.InterviewTurn("interviewer", HISTORY_QUESTION),
                                new InterviewSession.InterviewTurn("user", text)),
                        null,
                        agent));
        return id;
    }

    private JsonNode data(MvcResult result) throws Exception {
        assertThat(result.getResponse().getStatus()).isBetween(200, 202);
        return objectMapper.readTree(result.getResponse().getContentAsByteArray()).path("data");
    }

    private InterviewRunModel.Reply findHistory() {
        var message = objectMapper.createObjectNode().put("role", "assistant").putNull("content");
        message.putArray("tool_calls")
                .addObject()
                .put("id", "practice_call")
                .put("type", "function")
                .putObject("function")
                .put("name", "find_practice_evidence")
                .put("arguments", "{\"competencyId\":\"storage\",\"limit\":2}");
        return new InterviewRunModel.Reply(message, "tool_calls", objectMapper.createObjectNode());
    }

    private InterviewRunModel.Reply complete(boolean opening) {
        String checks =
                opening
                        ? "[]"
                        : """
                [{"dimension":"RESPONSIBILITY","claim":"候选人自述：%s","status":"SUPPORTED",
                  "evidence":[{"evidenceId":"E1","quote":"%s"}]}]
                """
                                .formatted(scenario.answer(), scenario.answer());
        return reply(
                """
                {"version":"phased-v2","phase":"ACTION","action":"COMPLETE",
                 "reason":"核对本轮自述","checks":%s}
                """
                        .formatted(checks));
    }

    private InterviewRunModel.Reply reply(String content) {
        return new InterviewRunModel.Reply(
                objectMapper.createObjectNode().put("role", "assistant").put("content", content),
                "stop",
                objectMapper.createObjectNode());
    }
}
