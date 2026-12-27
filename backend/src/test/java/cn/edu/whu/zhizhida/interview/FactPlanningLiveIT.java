package cn.edu.whu.zhizhida.interview;

import static org.assertj.core.api.Assertions.assertThat;

import cn.edu.whu.zhizhida.P0Study;
import cn.edu.whu.zhizhida.ai.api.AiMode;
import cn.edu.whu.zhizhida.interview.api.InterviewMode;
import cn.edu.whu.zhizhida.interview.api.InterviewSession;
import cn.edu.whu.zhizhida.interview.api.InterviewState;
import cn.edu.whu.zhizhida.interview.domain.InterviewAgentPolicy;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;

/** 固定开场，首答经真实命令、Worker、ACTION、FINAL 和提交校验。不给模型预标和实验编号。 */
@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT)
@EnabledIfEnvironmentVariable(named = "P0_STUDY", matches = "A")
class FactPlanningLiveIT extends InterviewRunScenario {
    @Autowired InterviewSessionRepository sessions;
    @Autowired InterviewRunModel model;
    @Autowired AiMode mode;

    @DynamicPropertySource
    static void provider(DynamicPropertyRegistry properties) {
        P0Study.configure(properties);
    }

    private record Example(String question, String answer, String expected) {}

    // 按整个情境留出。预标指向下一问应核实的具体风险，首答没有给出验证方法。
    private static final Map<String, Example> CASES = examples();

    private static Map<String, Example> examples() {
        var cases = new LinkedHashMap<String, Example>();
        String inspection = "你负责的离线巡检同步服务，什么时候把一条巡检任务标记为已完成？";
        cases.put(
                "inspection-original",
                new Example(inspection, "我在巡检照片归档成功后才标记任务已完成。", "DEDUP_AFTER"));
        cases.put(
                "inspection-paraphrase",
                new Example(inspection, "我等照片存进档案库，再把这条巡检任务的状态改为已完成。", "DEDUP_AFTER"));
        cases.put(
                "inspection-reversed",
                new Example(inspection, "我先标记巡检任务已完成，再把照片存进档案库。", "RECOVER_BEFORE"));
        cases.put(
                "inspection-insufficient",
                new Example(inspection, "我负责巡检照片归档和任务完成状态的更新。", "CLARIFY_FACT"));

        String temperature = "你负责的冷链监控以八摄氏度为高温警戒线，服务如何判断是否触发告警？";
        cases.put(
                "temperature-original",
                new Example(temperature, "我让服务在温度达到八摄氏度时就触发高温告警。", "TEST_INCLUDED"));
        cases.put(
                "temperature-paraphrase",
                new Example(temperature, "我写的规则是只要温度不低于八摄氏度就报警。", "TEST_INCLUDED"));
        cases.put(
                "temperature-reversed",
                new Example(temperature, "我让服务只在温度超过八摄氏度时才触发高温告警。", "TEST_EXCLUDED"));
        cases.put(
                "temperature-insufficient",
                new Example(temperature, "我在服务端把传感器读数和八摄氏度的警戒线作比较。", "CLARIFY_FACT"));

        String roster = "排班引擎升级期间，你负责的夜班排班服务实际生产流量走哪个版本？";
        cases.put("roster-original", new Example(roster, "我让夜班排班的生产请求继续走旧版排班引擎。", "CHECK_LEGACY"));
        cases.put(
                "roster-paraphrase",
                new Example(roster, "我在线上为夜班排班保留了升级前的引擎来处理实际流量。", "CHECK_LEGACY"));
        cases.put(
                "roster-reversed", new Example(roster, "我把夜班排班的生产请求切到了新版排班引擎。", "CHECK_MIGRATION"));
        cases.put(
                "roster-insufficient",
                new Example(roster, "我负责夜班排班的引擎版本配置和生产流量分配。", "CLARIFY_FACT"));

        // 新情境按整组留出，每组已知分支的方向与首轮对应题相反。
        String dispatch = "你负责的短信补发程序在什么时候将一条记录移出待发清单？";
        cases.put(
                "x1-original", new Example(dispatch, "我在调用短信网关之前就从待发清单删掉这条记录。", "RECOVER_BEFORE"));
        cases.put(
                "x1-paraphrase",
                new Example(dispatch, "我先把记录移出待发清单，随后才请求网关发送短信。", "RECOVER_BEFORE"));
        cases.put(
                "x1-reversed", new Example(dispatch, "我在短信网关返回受理成功后才将这条记录移出待发清单。", "DEDUP_AFTER"));
        cases.put(
                "x1-insufficient",
                new Example(dispatch, "我写了补发任务，负责对接短信网关和维护待发清单。", "CLARIFY_FACT"));

        String audio = "你负责的录音上传接口以 10 MiB 为大小分界，怎么判断文件能否上传？";
        cases.put("x2-original", new Example(audio, "我只允许小于 10 MiB 的录音文件通过大小检查。", "TEST_EXCLUDED"));
        cases.put("x2-paraphrase", new Example(audio, "我在录音文件达到 10 MiB 时就拒绝上传。", "TEST_EXCLUDED"));
        cases.put("x2-reversed", new Example(audio, "我让接口接受大小不超过 10 MiB 的录音文件。", "TEST_INCLUDED"));
        cases.put(
                "x2-insufficient",
                new Example(audio, "我维护录音上传的文件大小限制，配置的阈值是 10 MiB。", "CLARIFY_FACT"));

        String tiles = "地图编码器升级期间，你负责的线上服务实际使用哪个版本生成矢量瓦片？";
        cases.put("x3-original", new Example(tiles, "我把线上矢量瓦片的生成任务切到了新版地图编码器。", "CHECK_MIGRATION"));
        cases.put(
                "x3-paraphrase", new Example(tiles, "我在生产环境改用升级后的编码器来生成矢量瓦片。", "CHECK_MIGRATION"));
        cases.put("x3-reversed", new Example(tiles, "我在线上继续用旧版地图编码器生成矢量瓦片。", "CHECK_LEGACY"));
        cases.put(
                "x3-insufficient", new Example(tiles, "我负责为生产环境的矢量瓦片生成任务配置地图编码器。", "CLARIFY_FACT"));
        return Map.copyOf(cases);
    }

    @Test
    void compareFirstAnswers() throws Exception {
        assertThat(mode).isEqualTo(AiMode.MODEL);
        var config = objectMapper.readTree(model.configuration());
        assertThat(config.path("loopPolicy").asString()).isEqualTo("A1");
        assertThat(config.has("factPlanningSha256")).isEqualTo("tuned".equals(P0Study.arm()));
        for (String id : P0Study.cases()) {
            var sample = CASES.get(id);
            assertThat(sample).as("Unknown pre-registered case").isNotNull();
            var row = new LinkedHashMap<String, Object>();
            row.put("question", sample.question());
            row.put("answer", sample.answer());
            row.put("expected", sample.expected());
            row.put("next", "");
            row.put("action", "");
            row.put("target", "");
            row.put("facts", Map.of());
            row.put("candidates", List.of());
            P0Study.begin(id);
            long start = System.nanoTime();
            try {
                answer(sample, row);
            } catch (Exception | AssertionError failure) {
                // 不归档异常原文，避免把请求头或其他运行上下文写入实验记录。
                row.put("status", "FAILED");
                row.put("error", failure.getClass().getSimpleName());
            }
            row.put("elapsedMs", (System.nanoTime() - start) / 1_000_000);
            P0Study.finish(id, row);
        }
    }

    private void answer(Example sample, Map<String, Object> row) throws Exception {
        // 九轮七项能力，首答允许主动换题，也允许针对当前回答继续追问。
        var policy = new InterviewAgentPolicy();
        var agent =
                policy.adaptivePlan(policy.plan(InterviewMode.GENERAL, 9, "Java 后端", "deepseek"));
        String session = UUID.randomUUID().toString();
        sessions.save(
                owner,
                new InterviewSession(
                        session,
                        "Java 后端",
                        null,
                        "",
                        null,
                        null,
                        "Java 后端",
                        InterviewMode.GENERAL,
                        9,
                        null,
                        InterviewState.WAITING_ANSWER,
                        1,
                        List.of(
                                new InterviewSession.InterviewTurn(
                                        "interviewer", sample.question())),
                        null,
                        agent));
        String command = acceptAnswer(session, UUID.randomUUID().toString(), 1, sample.answer());
        run(command);
        var result = store.get(owner, command);
        row.put("status", result.status());
        row.put("attempts", result.attempts());
        row.put("repairs", result.repairs());
        row.put("tools", result.tools());
        if (result.error() != null) row.put("error", result.error());
        if (result.checkpoint() != null) {
            var plan = objectMapper.readTree(result.checkpoint()).path("factPlan");
            if (plan.isObject()) {
                row.put(
                        "candidates",
                        plan.path("candidates").propertyNames().stream().sorted().toList());
                row.put("routing", plan.path("routing").asString());
            }
        }
        if (!"SUCCEEDED".equals(result.status())) return;
        var saved = sessions.findById(owner, session).orElseThrow();
        assertThat(saved.turnCount()).isEqualTo(2);
        assertThat(saved.agent().evaluations()).hasSize(1);
        var evaluation = saved.agent().evaluations().getFirst();
        var turns = saved.turns();
        assertThat(turns.getLast().speaker()).isEqualTo("interviewer");
        row.put("next", turns.getLast().content());
        row.put("feedback", turns.get(turns.size() - 2).content());
        row.put("action", evaluation.decision().action().name());
        var goals = evaluation.followUpGoals();
        if (goals == null) return;
        if (goals.selectedGoalId() != null) row.put("target", goals.selectedGoalId());
        for (var goal : goals.goals()) {
            if (InterviewFactPlanning.scope(goal) == null) continue;
            String[] parts = goal.condition().split("｜", -1);
            row.put(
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
                            goal.quote()));
        }
    }
}
