package cn.edu.whu.zhizhida.knowledge;

import static cn.edu.whu.zhizhida.knowledge.GlobalBudgetCorpus.JSON;

import cn.edu.whu.zhizhida.ai.api.KnowledgeVectors;
import io.micrometer.core.instrument.MeterRegistry;
import java.net.URI;
import java.net.http.*;
import java.nio.file.*;
import java.sql.SQLException;
import java.text.Normalizer;
import java.time.Duration;
import java.util.*;
import java.util.concurrent.*;
import java.util.function.ToDoubleFunction;

/** 测试容器内从真实 HTTP 接口取样。分段计时不包含应用启动、首次建库、预热或结果校验。 */
public final class Phase4Search implements PublicQueries, KnowledgeVectors {
    private record Query(String id, String text) {}

    private static final class Trace {
        volatile long entered, vectorStarted, vectorFinished, finished;
        volatile String sqlState, vectorError;
    }

    private record Sample(
            String id,
            String hash,
            int references,
            String mode,
            String sqlState,
            String vectorError,
            double ms,
            double beforeVectorMs,
            double vectorMs,
            double afterVectorMs,
            double httpAndQueueMs) {}

    private final GlobalBudgetCorpus corpus;
    private final PublicReferenceSearch service;
    private final ConcurrentMap<String, Trace> traces = new ConcurrentHashMap<>();
    private MeterRegistry registry;

    private Phase4Search(GlobalBudgetCorpus corpus) {
        this.corpus = corpus;
        service = new PublicReferenceSearch(corpus.documents);
        service.enableHybrid(
                metrics -> {
                    registry = metrics;
                    return new HybridKnowledgeSearch(this, metrics);
                });
    }

    @Override
    public PublicReferenceSearch.Result search(String query, int topK) {
        var t = new Trace();
        // 向量查询可在独立线程执行。每一档的题目唯一，按查询关联两端的计时。
        if (traces.putIfAbsent(normalize(query), t) != null)
            throw new IllegalStateException("Duplicate query");
        t.entered = System.nanoTime();
        try {
            return service.search(query, topK);
        } finally {
            t.finished = System.nanoTime();
        }
    }

    private static String normalize(String query) {
        return Normalizer.normalize(query, Normalizer.Form.NFKC).strip();
    }

    @Override
    public List<Match> search(List<Scope> scopes, String query, int limit) {
        var t = Objects.requireNonNull(traces.get(query));
        t.vectorStarted = System.nanoTime();
        try {
            return corpus.vectors.search(scopes, query, limit);
        } catch (RuntimeException ex) {
            t.vectorError = ex.getClass().getSimpleName();
            for (Throwable cause = ex; cause != null; cause = cause.getCause()) {
                if (cause instanceof SQLException sql) {
                    t.sqlState = sql.getSQLState();
                    t.vectorError = "POSTGRES";
                } else if (String.valueOf(cause.getMessage()).contains("Embedding worker busy"))
                    t.vectorError = "EMBEDDING_BUSY";
            }
            throw ex;
        } finally {
            t.vectorFinished = System.nanoTime();
        }
    }

    @Override
    public String fingerprint() {
        return corpus.vectors.fingerprint();
    }

    @Override
    public void index(Scope scope, List<Fragment> fragments) {
        throw new UnsupportedOperationException();
    }

    @Override
    public void remove(Scope scope, String fingerprint) {
        throw new UnsupportedOperationException();
    }

    @Override
    public Map<String, Object> health() {
        return service.health();
    }

    @Override
    public void close() {
        service.close();
    }

    private static double ms(long nanos) {
        return nanos / 1e6;
    }

    private Sample call(HttpClient http, URI uri, Query q) throws Exception {
        var request =
                HttpRequest.newBuilder(uri)
                        .timeout(Duration.ofSeconds(30))
                        .header("Content-Type", "application/json")
                        .POST(
                                HttpRequest.BodyPublishers.ofString(
                                        JSON.writeValueAsString(
                                                Map.of("query", q.text, "topK", 3))))
                        .build();
        long started = System.nanoTime();
        var response = http.send(request, HttpResponse.BodyHandlers.ofString());
        long elapsed = System.nanoTime() - started;
        if (response.statusCode() != 200)
            throw new IllegalStateException("HTTP " + response.statusCode());
        var result = JSON.readTree(response.body());
        if (!result.path("references").isArray())
            throw new IllegalStateException("Invalid response");
        var t = Objects.requireNonNull(traces.remove(normalize(q.text)));
        long vectorStarted = t.vectorStarted, vectorFinished = t.vectorFinished;
        String error = t.vectorError;
        // 只计入响应路径上的等待，回退后才结束的向量 I/O 不计入该请求耗时。
        if ("bm25f".equals(result.path("mode").asString()) && error == null) {
            error = vectorStarted == 0 ? "PUBLIC_BYPASS" : "PUBLIC_CANCELLED";
            if (vectorStarted == 0) vectorStarted = t.finished;
        }
        if (error != null && (vectorFinished == 0 || vectorFinished > t.finished))
            vectorFinished = t.finished;
        if (t.entered > vectorStarted
                || vectorStarted > vectorFinished
                || vectorFinished > t.finished) throw new IllegalStateException("Missing timing");
        return new Sample(
                q.id,
                PublicReferenceSearch.sha256(response.body()),
                result.path("references").size(),
                result.path("mode").asString(),
                t.sqlState,
                error,
                ms(elapsed),
                ms(vectorStarted - t.entered),
                ms(vectorFinished - vectorStarted),
                ms(t.finished - vectorFinished),
                ms(elapsed - t.finished + t.entered));
    }

    private static double p(List<Sample> samples, ToDoubleFunction<Sample> value, double quantile) {
        return samples.stream()
                .mapToDouble(value)
                .sorted()
                .toArray()[(int) Math.ceil(samples.size() * quantile) - 1];
    }

    private long count(String key) {
        return ((Number) health().get(key)).longValue();
    }

    private double failures() {
        var counter =
                registry.find("knowledge.retrieval.failures")
                        .tag("reason", "vector_unavailable")
                        .counter();
        return counter == null ? 0 : counter.count();
    }

    private Map<String, Object> run(
            String phase, int level, HttpClient http, URI uri, List<Query> queries)
            throws Exception {
        long beforeHybrid = count("hybridQueries"), beforeFallback = count("fallbacks");
        double beforeFailure = failures();
        var ready = new CountDownLatch(level);
        var go = new CountDownLatch(1);
        var work = new ArrayList<Future<Sample>>();
        var rows = new ArrayList<Sample>();
        double wallMs;
        try (var workers = Executors.newFixedThreadPool(level)) {
            for (var q : queries)
                work.add(
                        workers.submit(
                                () -> {
                                    ready.countDown();
                                    go.await();
                                    return call(http, uri, q);
                                }));
            ready.await();
            long start = System.nanoTime();
            go.countDown();
            for (var result : work) rows.add(result.get());
            wallMs = ms(System.nanoTime() - start);
        }
        boolean down = phase.equals("unavailable");
        long hybrid = count("hybridQueries") - beforeHybrid;
        long fallback = count("fallbacks") - beforeFallback;
        double failed = failures() - beforeFailure;
        if (hybrid + fallback != rows.size()
                || failed != fallback
                || fallback != rows.stream().filter(r -> r.vectorError != null).count())
            throw new IllegalStateException("Counter mismatch");
        if (rows.stream()
                        .anyMatch(
                                s ->
                                        !(s.vectorError != null ? "bm25f" : "hybrid").equals(s.mode)
                                                || s.references > 3
                                                || (down && s.vectorError == null)
                                                || (!down && s.sqlState != null))
                || (down && level == 1 && rows.stream().anyMatch(s -> s.sqlState == null))
                || (!down && hybrid == 0)) throw new IllegalStateException("Unexpected route");
        var group = new LinkedHashMap<String, Object>();
        group.put("phase", phase);
        group.put("concurrency", level);
        group.put("requests", rows.size());
        group.put("wallMs", wallMs);
        group.put("requestsPerSecond", 1000.0 * rows.size() / wallMs);
        group.put("hybrid", hybrid);
        group.put("fallbacks", fallback);
        group.put("vectorFailures", failed);
        group.put("over3s", rows.stream().filter(s -> s.ms > 3000).count());
        group.put("p50Ms", p(rows, Sample::ms, .5));
        group.put("p95Ms", p(rows, Sample::ms, .95));
        group.put("beforeVectorP95Ms", p(rows, Sample::beforeVectorMs, .95));
        group.put("vectorP95Ms", p(rows, Sample::vectorMs, .95));
        group.put("afterVectorP95Ms", p(rows, Sample::afterVectorMs, .95));
        group.put("httpAndQueueP95Ms", p(rows, Sample::httpAndQueueMs, .95));
        group.put("observations", rows);
        return group;
    }

    private static List<Query> queries() throws Exception {
        var list = new ArrayList<Query>();
        var base = KnowledgeCorpusFixture.load(JSON, KnowledgeCorpusFixture.RESOURCE);
        var added = JSON.readTree(Files.readString(Path.of("/work/global-cases.json")));
        for (var set : List.of(base, added)) {
            var all = new ArrayList<Query>();
            for (var q : set.path("cases"))
                if (!q.path("evidence").isEmpty())
                    all.add(new Query(q.path("id").asString(), q.path("question").asString()));
            for (int n = 0; n < 12; n++) list.add(all.get(n * all.size() / 12));
        }
        return list;
    }

    public static void main(String[] args) throws Exception {
        String phase = args[0];
        var corpus = new GlobalBudgetCorpus("new");
        if (!phase.equals("unavailable")) corpus.requireComplete();
        var probe = new Phase4Search(corpus);
        var samples = new ArrayList<Map<String, Object>>();
        try (var server = new PublicRagServer("127.0.0.1", 0, probe);
                var http = HttpClient.newBuilder().version(HttpClient.Version.HTTP_1_1).build()) {
            server.start();
            var uri =
                    URI.create("http://127.0.0.1:" + server.port() + "/internal/public-rag/search");
            var cases = queries();
            for (int i = 0; i < 6; i++) probe.call(http, uri, cases.get(i * 4));
            for (String level : args[1].split(","))
                samples.add(probe.run(phase, Integer.parseInt(level), http, uri, cases));
            if (phase.equals("unavailable")) {
                // 单独调用正常的纯词项路径作为离线参照，不计入并发计时。
                try (var plain = new PublicReferenceSearch(corpus.documents)) {
                    for (var q : cases) {
                        String expected =
                                PublicReferenceSearch.sha256(
                                        JSON.writeValueAsString(plain.search(q.text, 3)));
                        for (var sample : samples) {
                            var observations = (List<?>) sample.get("observations");
                            if (observations.stream()
                                    .map(Sample.class::cast)
                                    .noneMatch(r -> r.id.equals(q.id) && r.hash.equals(expected)))
                                throw new IllegalStateException("Fallback rank drift " + q.id);
                            sample.put("matchedPureLexical", true);
                        }
                    }
                }
            }
        }
        Files.writeString(
                Path.of("/out/" + phase + ".json"),
                JSON.writeValueAsString(
                        Map.of("phase", phase, "digest", corpus.digest, "samples", samples)));
        System.out.println(phase + " groups=" + samples.size());
    }
}
