package cn.edu.whu.zhizhida.knowledge;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.*;

import cn.edu.whu.zhizhida.ai.LangChain4jReferenceClient;
import cn.edu.whu.zhizhida.ai.api.KnowledgeVectors;
import cn.edu.whu.zhizhida.common.execution.RunFailureException;
import java.net.ConnectException;
import java.nio.file.Path;
import java.time.Duration;
import java.util.*;
import java.util.concurrent.*;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.Timeout;
import tools.jackson.databind.json.JsonMapper;

/** 由 scripts/p1-search.mjs 单独运行。实际 MCP 和两端 HTTP，只在向量适配器注入故障。 */
class P1SearchProbe {
    private static final List<String> TOPICS =
            List.of(
                    "ReceiptGate",
                    "ClockSkew",
                    "CommitFence",
                    "RetryDelay",
                    "LeaseOwner",
                    "EventCursor");
    private static final List<String> QUESTIONS =
            List.of(
                    "ReceiptGate1",
                    "ClockSkew2",
                    "CommitFence3",
                    "RetryDelay4",
                    "LeaseOwner",
                    "EventCursor",
                    "AbsentSymbol",
                    "CommitFence AbsentLimit");
    private static final JsonMapper JSON = new JsonMapper();
    private volatile String phase = "warmup";
    private volatile CompletableFuture<HybridKnowledgeSearch.Ranking> ranking =
            new CompletableFuture<>();

    private static List<GlobalLibraryStore.Doc> documents() {
        var docs = new ArrayList<GlobalLibraryStore.Doc>();
        for (String topic : TOPICS)
            for (int i = 1; i <= 6; i++) {
                String title = topic + i;
                String content = topic + " " + title + " 订单处理规则，适用于并发写入事件的持久化和校验。";
                var meta =
                        new GlobalLibraryStore.Meta(
                                title, topic, "synthetic", null, null, List.of());
                docs.add(
                        new GlobalLibraryStore.Doc(
                                title, PublicReferenceSearch.sha256(content), meta, content));
            }
        return docs;
    }

    private PublicReferenceSearch index(boolean control) {
        var index = new PublicReferenceSearch(documents());
        assertThat(index.candidates()).hasSize(36);
        var fixed =
                index.candidates().reversed().stream()
                        .map(
                                hit ->
                                        new KnowledgeVectors.Match(
                                                new KnowledgeVectors.Scope(
                                                        hit.documentId(),
                                                        hit.version(),
                                                        hit.documentId()
                                                                .substring("global:".length())),
                                                hit.chunk().id()))
                        .toList();
        var vectors = mock(KnowledgeVectors.class);
        when(vectors.search(anyList(), anyString(), anyInt()))
                .thenAnswer(
                        call -> {
                            if ("slow".equals(phase)) Thread.sleep(3200);
                            if ("refused".equals(phase))
                                throw new IllegalStateException(
                                        new ConnectException("Connection refused"));
                            return fixed.stream().limit(call.<Integer>getArgument(2)).toList();
                        });
        index.enableHybrid(
                metrics -> {
                    var engine =
                            spy(
                                    control
                                            ? new HybridKnowledgeSearch(
                                                    vectors,
                                                    metrics,
                                                    new KnowledgeRetrievalSettings(),
                                                    Duration.ofSeconds(6))
                                            : new HybridKnowledgeSearch(vectors, metrics));
                    doAnswer(
                                    call -> {
                                        var future = ranking;
                                        var result =
                                                (HybridKnowledgeSearch.Ranking)
                                                        call.callRealMethod();
                                        future.complete(result);
                                        return result;
                                    })
                            .when(engine)
                            .searchPublic(anyList(), anyList(), anyString(), eq(30));
                    return engine;
                });
        return index;
    }

    @Test
    @Timeout(120)
    void compare() throws Exception {
        for (boolean control : List.of(true, false)) {
            phase = "warmup";
            try (var server = new PublicRagServer("127.0.0.1", 0, index(control))) {
                server.start();
                var mcp =
                        new ProcessBuilder(
                                        System.getProperty("p1.node"),
                                        Path.of("..", "scripts", "p1-search.mjs")
                                                .toAbsolutePath()
                                                .toString(),
                                        "--serve",
                                        String.valueOf(server.port()))
                                .redirectError(ProcessBuilder.Redirect.INHERIT)
                                .start();
                try {
                    int port = Integer.parseInt(mcp.inputReader().readLine());
                    try (var client =
                            new LangChain4jReferenceClient("http://127.0.0.1:" + port + "/mcp")) {
                        client.search(QUESTIONS.getFirst(), 3);
                        for (String next : List.of("normal", "slow", "refused", "recovered")) {
                            phase = next;
                            sample(client, control);
                        }
                    }
                } finally {
                    mcp.getOutputStream().close();
                    if (!mcp.waitFor(5, TimeUnit.SECONDS))
                        assertThat(mcp.destroyForcibly().waitFor(5, TimeUnit.SECONDS)).isTrue();
                }
            }
        }
    }

    private void sample(LangChain4jReferenceClient client, boolean control) throws Exception {
        var docs = documents();
        var lexical = new PublicReferenceSearch(docs);
        var elapsed = new ArrayList<Double>();
        int fallback = 0, timeouts = 0, before = 0, delivered = 0, negatives = 0, falseReturns = 0;
        for (String question : QUESTIONS) {
            var gold = docs.stream().filter(doc -> doc.key().startsWith(question)).toList();
            ranking = new CompletableFuture<>();
            String response = null;
            long start = System.nanoTime();
            try {
                response = client.search(question, 3);
            } catch (RunFailureException failure) {
                assertThat(failure.code()).isIn("TOOL_MCP_FAILED", "TOOL_MCP_UNAVAILABLE");
                assertThat(control && phase.equals("slow")).isTrue();
                assertThat(System.nanoTime() - start).isGreaterThanOrEqualTo(2_450_000_000L);
                assertThat(ranking.isDone()).isFalse();
                timeouts++;
            }
            elapsed.add((System.nanoTime() - start) / 1e6);
            // 客户端已结束计时。等待该题的迟到结果，避免混入下一题或把超时计为正确空答。
            var ranked = ranking.get(6, TimeUnit.SECONDS);
            assertThat(ranked.fallback())
                    .isEqualTo(phase.equals("refused") || (!control && phase.equals("slow")));
            if (ranked.fallback()) fallback++;
            before +=
                    (int)
                            gold.stream()
                                    .filter(
                                            doc ->
                                                    ranked.hits().stream()
                                                            .anyMatch(
                                                                    hit ->
                                                                            hit.documentId()
                                                                                    .equals(
                                                                                            doc
                                                                                                    .id())))
                                    .count();
            if (response == null) continue;
            var refs = JSON.readValue(response, PublicReferenceSearch.Reference[].class);
            if (ranked.fallback())
                assertThat(Arrays.asList(refs)).isEqualTo(lexical.search(question, 3).references());
            if (gold.isEmpty()) {
                negatives++;
                if (refs.length > 0) falseReturns++;
            }
            var expected =
                    gold.stream().map(doc -> "/knowledge?reference=global-" + doc.hash()).toList();
            assertThat(refs)
                    .hasSize(Math.min(3, gold.size()))
                    .extracting(PublicReferenceSearch.Reference::url)
                    .doesNotHaveDuplicates()
                    .isSubsetOf(expected);
            delivered += refs.length;
        }
        assertThat(timeouts).isEqualTo(control && phase.equals("slow") ? QUESTIONS.size() : 0);
        assertThat(before).isEqualTo(16);
        elapsed.sort(null);
        System.out.printf(
                Locale.ROOT,
                "P1-SEARCH %s %s n=%d p95=%.1fms timeouts=%d fallback=%d pre=%d delivered=%d false=%d/%d%n",
                control ? "control" : "bounded",
                phase,
                elapsed.size(),
                elapsed.get((int) Math.ceil(elapsed.size() * .95) - 1),
                timeouts,
                fallback,
                before,
                delivered,
                falseReturns,
                negatives);
    }
}
