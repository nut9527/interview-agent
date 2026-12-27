package cn.edu.whu.zhizhida;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.util.List;
import java.util.Map;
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
        properties.add("interview.agent.adaptive-routing-enabled", () -> true);
        properties.add("interview.runs.claim-binding-enabled", () -> true);
        properties.add("interview.runs.fact-planning-enabled", () -> arm().equals("tuned"));
        properties.add("interview.shadow-review.enabled", () -> false);
        properties.add("learning.practice-tools-enabled", () -> !a);
        properties.add("learning.paired-practice-enabled", () -> arm().equals("paired"));
        properties.add("spring.test.mockmvc.print", () -> "none");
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
