package cn.edu.whu.zhizhida.knowledge;

import static org.assertj.core.api.Assertions.assertThat;

import cn.edu.whu.zhizhida.ai.LangChain4jKnowledgeVectors;
import cn.edu.whu.zhizhida.ai.api.KnowledgeVectors;
import cn.edu.whu.zhizhida.interview.api.KnowledgeSnapshot;
import cn.edu.whu.zhizhida.knowledge.api.KnowledgeDocument.Hit;
import cn.edu.whu.zhizhida.knowledge.domain.KnowledgeText;
import dev.langchain4j.model.openai.OpenAiEmbeddingModel;
import dev.langchain4j.store.embedding.inmemory.InMemoryEmbeddingStore;
import io.micrometer.core.instrument.simple.SimpleMeterRegistry;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.function.Supplier;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

/** 只在评测容器内运行。每种分块独立建索引，三个上下文预算共享同一次真实排名。 */
public final class ReferenceTokenBudget {
    private static final int[] BUDGETS = {1000, 2000, 4000};
    private static final String MODEL = "bge-small-zh-v1.5-q";

    // 与原始题目 evidence 数组一一对应。rank 从 1 开始，end 是块内引文结束的 UTF-16 偏移。
    private record Position(int rank, int end) {}

    private record Window(
            int budget,
            int tokens,
            int kept,
            int lastChars,
            boolean truncated,
            boolean exhausted) {}

    private record Ranking(
            String id,
            String split,
            String kind,
            int depth,
            String route,
            long micros,
            int top6Tokens,
            List<String> rankedIds,
            List<Position> gold,
            List<Window> windows) {}

    private static Position locate(List<Hit> ranked, JsonNode evidence) {
        String document = evidence.path("documentId").asString();
        String heading = evidence.path("heading").asString();
        String quote = evidence.path("quote").asString();
        for (int i = 0; i < ranked.size(); i++) {
            var hit = ranked.get(i);
            if (!document.equals(hit.documentId()) || !heading.equals(hit.chunk().heading()))
                continue;
            int start = hit.chunk().content().indexOf(quote);
            if (start >= 0) return new Position(i + 1, start + quote.length());
        }
        return new Position(0, 0);
    }

    private static Ranking evaluate(
            JsonNode item, int depth, String route, boolean warmup, Supplier<List<Hit>> retrieve) {
        if (warmup) retrieve.get();
        long start = System.nanoTime();
        var ranked = retrieve.get();
        long micros = (System.nanoTime() - start) / 1000;
        var ids = ranked.stream().map(hit -> hit.chunk().id()).toList();
        assertThat(ids).doesNotHaveDuplicates().hasSizeLessThanOrEqualTo(depth);
        var bodies = ranked.stream().map(hit -> hit.chunk().content()).toList();
        var packed = TokenBudgetContext.pack(bodies, BUDGETS);
        var windows = new ArrayList<Window>();
        for (int i = 0; i < BUDGETS.length; i++) {
            var slice = packed.get(i);
            var parts = slice.parts();
            windows.add(
                    new Window(
                            BUDGETS[i],
                            slice.tokens(),
                            parts.size(),
                            parts.isEmpty() ? 0 : parts.getLast().length(),
                            slice.truncated(),
                            slice.exhausted()));
        }
        // 排序和截断均完成后再读标注，避免把正确答案用于候选选择。
        var gold = item.path("evidence").valueStream().map(e -> locate(ranked, e)).toList();
        return new Ranking(
                item.path("id").asString(),
                item.path("split").asString(),
                item.path("kind").asString(),
                depth,
                route,
                micros,
                TokenBudgetContext.count(bodies.subList(0, Math.min(6, bodies.size()))),
                ids,
                gold,
                windows);
    }

    private static KnowledgeVectors.Scope scope(KnowledgeSnapshot snapshot) {
        return new KnowledgeVectors.Scope(snapshot.id(), snapshot.version(), snapshot.sha256());
    }

    public static void main(String[] args) throws Exception {
        var json = new JsonMapper();
        var fixture = KnowledgeCorpusFixture.load(json, KnowledgeCorpusFixture.RESOURCE);
        var model =
                OpenAiEmbeddingModel.builder()
                        .baseUrl("http://127.0.0.1:18093/v1")
                        .apiKey("local")
                        .modelName(MODEL)
                        .dimensions(512)
                        .maxRetries(0)
                        .timeout(Duration.ofSeconds(30))
                        .build();
        var vectors =
                new LangChain4jKnowledgeVectors(
                        model, new InMemoryEmbeddingStore<>(), MODEL + ":512", 0.55);
        var snapshots = new ArrayList<KnowledgeSnapshot>();
        var chunks = new LinkedHashMap<String, Hit>();
        for (var doc : fixture.path("documents")) {
            String id = doc.path("id").asString();
            var snapshot =
                    new KnowledgeSnapshot(
                            id,
                            doc.path("title").asString(),
                            doc.path("file").asString(),
                            1,
                            doc.path("contentSha256").asString(),
                            doc.path("content").asString(),
                            List.of());
            snapshots.add(snapshot);
            var blocks =
                    KnowledgeText.split(id, 1, snapshot.content()).stream()
                            .filter(KnowledgeText::isEvidence)
                            .toList();
            for (var block : blocks) {
                var hit = new Hit(id, snapshot.title(), snapshot.sourceName(), 1, block, 0);
                assertThat(chunks.put(block.id(), hit)).isNull();
            }
            vectors.index(
                    scope(snapshot),
                    blocks.stream()
                            .map(
                                    b ->
                                            new KnowledgeVectors.Fragment(
                                                    b.id(), KnowledgeText.embeddingText(b)))
                            .toList());
        }
        assertThat(chunks).hasSize("old".equals(args[0]) ? 1880 : 467);
        var rows = new ArrayList<Ranking>();
        var metrics = new SimpleMeterRegistry();
        try {
            for (int depth : new int[] {30, 100}) {
                var settings = new KnowledgeRetrievalSettings(60, depth, depth, 2);
                var hybrid = new HybridKnowledgeSearch(vectors, metrics, settings);
                boolean warmup = true;
                for (var item : fixture.path("cases")) {
                    String query = item.path("question").asString();
                    var allowed = item.path("scope").valueStream().map(JsonNode::asString).toList();
                    var docs = snapshots.stream().filter(d -> allowed.contains(d.id())).toList();
                    assertThat(docs).hasSize(allowed.size()).hasSizeBetween(1, 5);
                    var scopes = docs.stream().map(ReferenceTokenBudget::scope).toList();
                    var hits =
                            chunks.values().stream()
                                    .filter(hit -> allowed.contains(hit.documentId()))
                                    .toList();
                    rows.add(
                            evaluate(
                                    item,
                                    depth,
                                    "bm25f",
                                    warmup,
                                    () -> KnowledgeText.rank(hits, query, depth)));
                    rows.add(
                            evaluate(
                                    item,
                                    depth,
                                    "bge",
                                    warmup,
                                    () ->
                                            vectors.search(scopes, query, depth).stream()
                                                    .map(
                                                            m ->
                                                                    Objects.requireNonNull(
                                                                            chunks.get(
                                                                                    m.chunkId())))
                                                    .toList()));
                    rows.add(
                            evaluate(
                                    item,
                                    depth,
                                    "hybrid",
                                    warmup,
                                    () -> hybrid.search(docs, hits, query, depth)));
                    warmup = false;
                }
            }
            assertThat(metrics.find("knowledge.retrieval.failures").counter()).isNull();
        } finally {
            metrics.close();
        }
        Files.writeString(
                Path.of(args[1]),
                json.writeValueAsString(
                        Map.of(
                                "variant",
                                args[0],
                                "fixtureSha256",
                                fixture.path("fixtureSha256").asString(),
                                "evidenceChunks",
                                chunks.size(),
                                "rows",
                                rows)));
        System.out.println(args[0] + " evidence=" + chunks.size() + " rankings=" + rows.size());
    }

    private ReferenceTokenBudget() {}
}
