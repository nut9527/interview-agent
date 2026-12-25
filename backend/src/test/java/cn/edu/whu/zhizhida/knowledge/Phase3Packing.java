package cn.edu.whu.zhizhida.knowledge;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.*;
import tools.jackson.databind.json.JsonMapper;

/** 标签与原始文档均不传入拼装器。导出块号及原文起止偏移，Node 独立核对来源、引文和排名。 */
public final class Phase3Packing {
    private record Chunk(String body, String heading) {}

    private record Row(String id, String query, Map<String, List<Integer>> ranks) {}

    private record Batch(Map<Integer, Chunk> chunks, List<Row> rows) {}

    private record Window(
            String id,
            String route,
            String strategy,
            int budget,
            int tokens,
            List<int[]> spans,
            long nanos) {}

    private static Window measure(
            Row row, String route, List<String> bodies, int budget, String strategy) {
        var ids = row.ranks.get(route);
        long started = System.nanoTime();
        var spans = new ArrayList<int[]>();
        int tokens;
        if (!strategy.equals("prefix")) {
            var packed =
                    strategy.equals("compact")
                            ? EvidenceWindow.pack(row.query, bodies, budget)
                            : ParagraphWindow.pack(
                                    row.query, bodies, budget, strategy.equals("prose"));
            tokens = packed.tokens();
            for (var s : packed.slices())
                spans.add(new int[] {ids.get(s.index()), s.start(), s.end()});
        } else {
            var prefix = TokenBudgetContext.pack(bodies, budget).getFirst();
            tokens = prefix.tokens();
            for (int i = 0; i < prefix.parts().size(); i++)
                spans.add(new int[] {ids.get(i), 0, prefix.parts().get(i).length()});
        }
        long elapsed = System.nanoTime() - started;
        if (tokens > budget) throw new IllegalStateException("Exceeded budget");
        return new Window(row.id, route, strategy, budget, tokens, spans, elapsed);
    }

    public static void main(String[] args) throws Exception {
        var json = new JsonMapper();
        var batch = json.readValue(Files.readString(Path.of(args[0])), Batch.class);
        var windows = new ArrayList<Window>();
        var strategies = List.of("prefix", "compact", "paragraph", "prose");
        int n = 0;
        for (var row : batch.rows) {
            for (var entry : row.ranks.entrySet()) {
                var bodies =
                        entry.getValue().stream().map(id -> batch.chunks.get(id).body).toList();
                if (n == 0) {
                    for (int i = 0; i < 8; i++)
                        measure(
                                row,
                                entry.getKey(),
                                bodies,
                                2000,
                                strategies.get(i % strategies.size()));
                }
                for (int budget : new int[] {1000, 2000, 4000}) {
                    for (int i = 0; i < strategies.size(); i++)
                        windows.add(
                                measure(
                                        row,
                                        entry.getKey(),
                                        bodies,
                                        budget,
                                        strategies.get((n + i) % strategies.size())));
                    n++;
                }
            }
        }
        Files.writeString(Path.of(args[1]), json.writeValueAsString(windows));
        System.out.println("windows=" + windows.size());
    }
}
