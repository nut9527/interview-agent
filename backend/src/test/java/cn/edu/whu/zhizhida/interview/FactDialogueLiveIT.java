package cn.edu.whu.zhizhida.interview;

import static org.assertj.core.api.Assertions.assertThat;

import cn.edu.whu.zhizhida.P0Study;
import cn.edu.whu.zhizhida.ai.api.AiMode;
import cn.edu.whu.zhizhida.interview.api.InterviewAgentState;
import cn.edu.whu.zhizhida.interview.api.InterviewMode;
import cn.edu.whu.zhizhida.interview.api.InterviewSession;
import cn.edu.whu.zhizhida.interview.api.InterviewState;
import cn.edu.whu.zhizhida.interview.domain.InterviewAgentPolicy;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.function.BiFunction;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;

/** 固定开场和候选人脚本。模型负责六轮决策，服务器执行真实的能力覆盖和提交约束。 */
@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT)
@EnabledIfEnvironmentVariable(named = "RUN_REAL_AGENT_EVAL", matches = "true")
@EnabledIfEnvironmentVariable(named = "P0_STUDY", matches = "A")
@EnabledIfEnvironmentVariable(named = "P0_CASES", matches = "d[1-6](,d[1-6])*")
class FactDialogueLiveIT extends SixRoundLiveDialogue {
    private static final String CERTIFICATE = "在你负责的电子证书服务里，什么时候把签发任务标记为完成？";
    private static final String BOOKING = "你负责的场馆预约接口要求提前 48 小时，如何判断预约是否满足提前量要求？";
    private static final String BILL = "账单渲染器升级期间，你维护的生产服务实际用哪个版本生成月账单 PDF？";

    private record Script(
            String question,
            String answer,
            String expected,
            String secondAnswer,
            String secondValue,
            String evidence) {}

    // 预标和分组仅供离线分析。选答不依赖模型内部目标、评分或实验开关。
    private static final Map<String, Script> SCRIPTS =
            Map.of(
                    "d1",
                            new Script(
                                    CERTIFICATE,
                                    "我等电子证书签发成功后才把签发任务标记为完成。",
                                    "DEDUP_AFTER",
                                    "更正一下，我把先后说反了。我先标记签发任务完成，再请求签发电子证书。",
                                    "BEFORE",
                                    "我用任务编号查完成表和证书表的差集，把没有证书的任务提交人工复核。"),
                    "d2",
                            new Script(
                                    CERTIFICATE,
                                    "我写了证书签发调用和任务完成状态的更新逻辑。",
                                    "CLARIFY_FACT",
                                    "我等电子证书签发成功后才把签发任务标记为完成。",
                                    "AFTER",
                                    "我给证书表的任务编号加了唯一约束，重复请求返回已存在的证书编号。"),
                    "d3",
                            new Script(
                                    BOOKING,
                                    "我允许距离开场时间至少 48 小时的预约通过。",
                                    "TEST_INCLUDED",
                                    "刚才说错了，我只允许距离开场时间严格超过 48 小时的预约通过。",
                                    "EXCLUSIVE",
                                    "我固定服务器时钟，恰好提前 48 小时请求被拒，多一秒则通过。"),
                    "d4",
                            new Script(
                                    BOOKING,
                                    "我在预约接口里比较申请时间到开场的时长，阈值设成 48 小时。",
                                    "CLARIFY_FACT",
                                    "我允许距离开场时间至少 48 小时的预约通过，正好 48 小时也可以。",
                                    "INCLUSIVE",
                                    "我固定服务器时钟，恰好提前 48 小时请求通过，少一秒则被拒。"),
                    "d5",
                            new Script(
                                    BILL,
                                    "我在线上继续用旧版渲染器生成月账单 PDF。",
                                    "CHECK_LEGACY",
                                    "更正一下，线上实际已经切到新版渲染器生成月账单 PDF。",
                                    "NEW",
                                    "我用相同账期样本比对金额与分页，金额不一致就回切旧版。"),
                    "d6",
                            new Script(
                                    BILL,
                                    "我维护月账单 PDF 的生成任务和渲染器配置。",
                                    "CLARIFY_FACT",
                                    "我在线上继续用旧版渲染器生成月账单 PDF。",
                                    "OLD",
                                    "我查了生产任务的版本日志，再拿现有模板跑旧版，核对金额和分页。"));

    @Test
    void compareDialogues() throws Exception {
        assertThat(mode).isEqualTo(AiMode.MODEL);
        var config = objectMapper.readTree(model.configuration());
        assertThat(config.path("loopPolicy").asString()).isEqualTo("A1");
        assertThat(config.has("factPlanningSha256")).isEqualTo("tuned".equals(P0Study.arm()));
        assertThat(P0Study.cases()).doesNotHaveDuplicates();
        for (String id : P0Study.cases()) {
            var script = SCRIPTS.get(id);
            var row = new LinkedHashMap<String, Object>();
            row.put("question", script.question());
            row.put("answer", script.answer());
            row.put("expected", script.expected());
            row.put("secondAnswer", script.secondAnswer());
            row.put("secondValue", script.secondValue());
            runCase(id, row, (round, state) -> response(script, round, state));
        }
    }

    // 首轮即换题时先完成更正或补充，再回答新能力。后续每个能力只使用同一份材料。
    private static String response(Script script, int round, InterviewAgentState state) {
        if (round == 1) return script.answer();
        String competency = state.activeCompetencyId();
        boolean followUp = state.evaluations().getLast().competencyId().equals(competency);
        String answer =
                switch (competency) {
                    case "experience" -> "";
                    case "problem" ->
                            followUp
                                    ? "我把请求编号和处理结果连起来检查，故意让客户端超时再发一次，核对是否出现第二份业务结果。"
                                    : "我排查过客户端超时后的重试问题。比起关闭重试，我选择按请求编号核对处理结果，代价是多一次查询。";
                    case "collaboration" ->
                            followUp
                                    ? "我把两个不同预期列在评审单里，让产品确认，再由测试同事把最终结论写成回归用例。"
                                    : "测试同事和我对失败时如何提示有分歧。我整理了请求和返回示例，与产品确认提示文案，补进接口文档。";
                    case "expertise" ->
                            followUp
                                    ? "我让两条线程同时处理一个编号，核对数据库只有一条记录，再核对失败请求可以按编号查到结果。"
                                    : "我用数据库唯一索引限制同一请求编号重复写入，冲突时按编号查询已有结果。这个约束管不到外部服务。";
                    case "delivery" ->
                            followUp
                                    ? "我对照回归清单逐项核查了正常和重试请求的日志。演练只在测试环境做过，没有线上收益数据。"
                                    : "临近交付时我先保证核心流程和失败重试可验收，暂缓统计页面。我与测试同事核对了回归结果。";
                    default -> throw new IllegalStateException("Unexpected competency");
                };
        if (round == 2) return script.secondAnswer() + answer;
        return "problem".equals(competency) && !followUp ? script.evidence() + answer : answer;
    }
}

/** 对照套件共用服务端执行和逐轮记录，回答脚本只依赖轮次及当前能力。 */
abstract class SixRoundLiveDialogue extends InterviewRunScenario {
    @Autowired JdbcTemplate jdbc;
    @Autowired InterviewSessionRepository sessions;
    @Autowired InterviewRunModel model;
    @Autowired AiMode mode;

    private static final int ROUNDS = 6;
    private static final String ROLE = "Java 后端";

    @DynamicPropertySource
    static void provider(DynamicPropertyRegistry properties) {
        P0Study.configure(properties);
    }

    final void runCase(
            String id,
            Map<String, Object> row,
            BiFunction<Integer, InterviewAgentState, String> answer)
            throws Exception {
        var rounds = new ArrayList<Map<String, Object>>();
        row.put("rounds", rounds);
        P0Study.begin(id);
        long start = System.nanoTime();
        try {
            dialogue(id, row, rounds, answer);
        } catch (Exception | AssertionError error) {
            // 保留已完成的各轮，不归档可能含运行上下文的异常原文。
            row.put("status", "FAILED");
            row.put("error", error.getClass().getSimpleName());
        }
        row.put("elapsedMs", (System.nanoTime() - start) / 1_000_000);
        for (var key : List.of("attempts", "repairs", "tools")) {
            row.put(
                    key,
                    rounds.stream()
                            .mapToInt(r -> ((Number) r.getOrDefault(key, 0)).intValue())
                            .sum());
        }
        P0Study.finish(id, row);
    }

    private void dialogue(
            String id,
            Map<String, Object> row,
            List<Map<String, Object>> rounds,
            BiFunction<Integer, InterviewAgentState, String> answer)
            throws Exception {
        var policy = new InterviewAgentPolicy();
        var agent =
                policy.adaptivePlan(policy.plan(InterviewMode.GENERAL, ROUNDS, ROLE, "deepseek"));
        row.put("plan", agent.plan().stream().map(InterviewAgentState.Competency::id).toList());
        String session = UUID.randomUUID().toString();
        var current =
                new InterviewSession(
                        session,
                        ROLE,
                        null,
                        "",
                        null,
                        null,
                        ROLE,
                        InterviewMode.GENERAL,
                        ROUNDS,
                        null,
                        InterviewState.WAITING_ANSWER,
                        1,
                        List.of(
                                new InterviewSession.InterviewTurn(
                                        "interviewer", (String) row.get("question"))),
                        null,
                        agent);
        sessions.save(owner, current);
        for (int round = 1; round <= ROUNDS; round++) {
            var routing = policy.routing(current.agent(), round, ROUNDS);
            var step = new LinkedHashMap<String, Object>();
            rounds.add(step);
            String text = answer.apply(round, current.agent());
            step.put("round", round);
            step.put("competency", routing.current().id());
            step.put("allowed", routing.allowedActions());
            step.put("question", current.turns().getLast().content());
            step.put("answer", text);
            step.put("action", "");
            step.put("feedback", "");
            step.put("next", "");
            step.put("target", "");
            step.put("facts", Map.of());
            step.put("candidates", List.of());
            step.put("routing", "");
            long start = System.nanoTime();
            try {
                String command = acceptAnswer(session, UUID.randomUUID().toString(), round, text);
                run(command);
                var result = store.get(owner, command);
                step.put("status", result.status());
                step.put("attempts", result.attempts());
                if (id.startsWith("e")) step.put("ledger", P0Study.attempts(jdbc, command));
                step.put("repairs", result.repairs());
                step.put("tools", result.tools());
                if (result.checkpoint() != null) {
                    var plan = objectMapper.readTree(result.checkpoint()).path("factPlan");
                    if (plan.isObject()) {
                        step.put(
                                "candidates",
                                plan.path("candidates").propertyNames().stream().sorted().toList());
                        step.put("routing", plan.path("routing").asString());
                    }
                }
                if (!"SUCCEEDED".equals(result.status())) {
                    String code = result.error() == null ? "UNFINISHED" : result.error();
                    step.put("error", code);
                    row.put("status", "FAILED");
                    row.put("error", code);
                    return;
                }
                current = sessions.findById(owner, session).orElseThrow();
                recordDecision(current, step, round);
            } catch (Exception | AssertionError error) {
                step.put("status", "FAILED");
                step.put("error", error.getClass().getSimpleName());
                throw error;
            } finally {
                step.put("elapsedMs", (System.nanoTime() - start) / 1_000_000);
            }
        }
        row.put("status", "SUCCEEDED");
    }

    private static void recordDecision(
            InterviewSession current, Map<String, Object> step, int round) {
        boolean last = round == ROUNDS;
        assertThat(current.state())
                .isEqualTo(last ? InterviewState.FINISHED : InterviewState.WAITING_ANSWER);
        assertThat(current.turnCount()).isEqualTo(Math.min(round + 1, ROUNDS));
        assertThat(current.agent().evaluations()).hasSize(round);
        var evaluation = current.agent().evaluations().getLast();
        assertThat(evaluation.competencyId()).isEqualTo(step.get("competency"));
        var turns = current.turns();
        step.put("feedback", turns.get(turns.size() - 2).content());
        step.put(last ? "summary" : "next", turns.getLast().content());
        step.put("action", evaluation.decision().action().name());
        var goals = evaluation.followUpGoals();
        if (goals == null) return;
        if (goals.selectedGoalId() != null) step.put("target", goals.selectedGoalId());
        for (var goal : goals.goals()) {
            if (InterviewFactPlanning.scope(goal) == null) continue;
            String[] parts = goal.condition().split("｜", -1);
            step.put(
                    "facts",
                    Map.of(
                            "relation",
                            goal.id().substring("FACT_".length()),
                            "subject",
                            goal.label(),
                            "stage",
                            parts[0],
                            "condition",
                            parts[1],
                            "value",
                            parts[2],
                            "quote",
                            goal.quote(),
                            "status",
                            goal.status().name()));
        }
    }
}
