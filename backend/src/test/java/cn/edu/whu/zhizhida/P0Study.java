package cn.edu.whu.zhizhida;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.util.List;
import java.util.Map;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.context.DynamicPropertyRegistry;
import tools.jackson.databind.json.JsonMapper;

/** 只供显式启动的合成对照实验。测试进程只得到一次性本地代理凭据。 */
public final class P0Study {
    private P0Study() {}

    public static String arm() {
        return System.getenv("P0_ARM");
    }

    public static List<String> cases() {
        return List.of(System.getenv("P0_CASES").split(","));
    }

    public static void configure(DynamicPropertyRegistry properties) {
        String proxy = System.getenv("P0_PROXY");
        String token = System.getenv("P0_TOKEN");
        boolean a = "A".equals(System.getenv("P0_STUDY"));
        if (!"true".equals(System.getenv("RUN_REAL_AGENT_EVAL"))
                || !(a ? List.of("base", "tuned") : List.of("off", "rotation", "paired"))
                        .contains(arm())
                || proxy == null
                || !proxy.matches("http://127[.]0[.]0[.]1:[1-9][0-9]{0,4}")
                || token == null
                || !token.matches("[a-f0-9-]{36}")) {
            throw new IllegalStateException("Use the isolated P0 study runner");
        }
        properties.add("ai.provider", () -> "deepseek");
        properties.add("ai.api-key", () -> token);
        properties.add("ai.deepseek.base-url", () -> proxy);
        properties.add("ai.deepseek.model", () -> "deepseek-flash");
        properties.add("ai.deepseek.thinking", () -> "disabled");
        properties.add("ai.deepseek.timeout-seconds", () -> 25);
        properties.add("agent.vector.enabled", () -> false);
        properties.add("interview.runs.worker-enabled", () -> false);
        properties.add("interview.runs.loop-policy", () -> "A1");
        if (System.getenv("P0_VARIANT") != null) {
            properties.add(
                    "interview.runs.prompt-layout",
                    () ->
                            "FINAL_PREFIX".equals(System.getenv("P0_VARIANT"))
                                    ? "FINAL_PREFIX"
                                    : "LEGACY");
        }
        properties.add("interview.agent.adaptive-routing-enabled", () -> true);
        properties.add("interview.runs.claim-binding-enabled", () -> true);
        properties.add("interview.runs.fact-planning-enabled", () -> arm().equals("tuned"));
        properties.add("interview.shadow-review.enabled", () -> false);
        properties.add("learning.practice-tools-enabled", () -> !a);
        properties.add("learning.paired-practice-enabled", () -> arm().equals("paired"));
        properties.add("spring.test.mockmvc.print", () -> "none");
    }

    // 使用服务端实际预占的阶段。ACTION 停用工具时也会要求 JSON，不能靠 tool_choice 猜阶段。
    public static List<Map<String, Object>> attempts(JdbcTemplate jdbc, String run) {
        return jdbc.queryForList(
                """
                SELECT SHA2(a.attempt_id,256) AS attempt, a.ordinal, a.budget_phase AS phase,
                       r.expected_turn AS roundNumber,
                       JSON_UNQUOTE(JSON_EXTRACT(r.config_json,'$.claimBinding.templateSha256')) AS template,
                       COALESCE(JSON_UNQUOTE(JSON_EXTRACT(r.config_json,'$.claimBinding.layout')), 'LEGACY') AS layout
                FROM interview_model_attempts a JOIN interview_runs r ON r.id=a.run_id
                WHERE a.run_id=? ORDER BY a.ordinal
                """,
                run);
    }

    public static void begin(String id) throws IOException {
        record(Map.of("id", id, "kind", "BEGIN"));
    }

    public static void finish(String id, Map<String, ?> row) throws IOException {
        record(Map.of("id", id, "kind", "RESULT", "row", row));
    }

    private static void record(Map<String, ?> data) throws IOException {
        Path dir = Path.of(System.getenv("P0_DIR")).toRealPath();
        if (!dir.getParent().equals(Path.of("..", ".runtime").toRealPath())
                || !dir.getFileName().toString().startsWith("p0-live-")) {
            throw new IllegalStateException("Invalid study output");
        }
        Files.writeString(
                dir.resolve("progress.jsonl"),
                new JsonMapper().writeValueAsString(data) + "\n",
                StandardOpenOption.APPEND,
                java.nio.file.LinkOption.NOFOLLOW_LINKS);
    }
}
