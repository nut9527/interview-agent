package cn.edu.whu.zhizhida.knowledge;

import static cn.edu.whu.zhizhida.knowledge.GlobalBudgetCorpus.JSON;

import cn.edu.whu.zhizhida.knowledge.api.KnowledgeDocument.Hit;
import cn.edu.whu.zhizhida.knowledge.domain.KnowledgeText;
import io.micrometer.core.instrument.simple.SimpleMeterRegistry;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.*;
import java.util.stream.Collectors;

/** 全库检索只读问题。原始标注只在排名完成后用于评分，不选择来源或章节。 */
public final class GlobalTokenBudget {
    private static final int[] BUDGETS = {1000, 2000, 4000};

    record Evidence(String doc, String heading, int start, String text) {}

    record Question(
            String id,
            String split,
            String kind,
            String cohort,
            String topic,
            String query,
            List<Evidence> evidence) {}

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
            String cohort,
            String topic,
            int depth,
            String route,
            int top6Tokens,
            List<Integer> rankedIds,
            List<Position> gold,
            List<Position> verbatim,
            List<Window> windows) {}

    private record Section(String doc, String heading) {}

    final GlobalBudgetCorpus corpus;
    private final Map<String, Hit> byId = new HashMap<>();
    private final Map<String, Integer> numbers = new HashMap<>();
    private final List<Question> cases = new ArrayList<>();
    private final String fixture;

    GlobalTokenBudget(String variant) throws Exception {
        corpus = new GlobalBudgetCorpus(variant);
        for (var h : corpus.hits) {
            if (byId.put(h.chunk().id(), h) != null)
                throw new IllegalStateException("Duplicate block");
            numbers.put(h.chunk().id(), byId.size());
        }
        var base = KnowledgeCorpusFixture.load(JSON, KnowledgeCorpusFixture.RESOURCE);
        var local = Files.readString(Path.of("/work/global-cases.json"));
        fixture =
                PublicReferenceSearch.sha256(
                        corpus.digest
                                + "\n"
                                + base.path("fixtureSha256").asString()
                                + "\n"
                                + local);
        var seeds =
                corpus.documents.stream()
                        .collect(Collectors.toMap(GlobalLibraryStore.Doc::key, d -> d));
        var all =
                corpus.documents.stream()
                        .collect(Collectors.toMap(GlobalLibraryStore.Doc::hash, d -> d));
        for (var q : base.path("cases")) {
            if (q.path("evidence").isEmpty()) continue;
            var evidence = new ArrayList<Evidence>();
            for (var e : q.path("evidence")) {
                var d = seeds.get("seed:" + e.path("documentId").asString());
                String quote = e.path("quote").asString();
                if (quote.isBlank() || !d.content().contains(quote))
                    throw new IllegalStateException("Anchor mismatch " + q.path("id").asString());
                evidence.add(new Evidence(d.id(), e.path("heading").asString(), -1, quote));
            }
            cases.add(
                    new Question(
                            q.path("id").asString(),
                            q.path("split").asString(),
                            q.path("kind").asString(),
                            "anchor",
                            "original",
                            q.path("question").asString(),
                            evidence));
        }
        if (cases.size() != 80) throw new IllegalStateException("Anchor count");
        for (var q : JSON.readTree(local).path("cases")) {
            var evidence = new ArrayList<Evidence>();
            for (var e : q.path("evidence")) {
                var d = all.get(e.path("documentSha256").asString());
                if (d == null || !d.key().startsWith("file:"))
                    throw new IllegalStateException(
                            "Local document mismatch " + q.path("id").asString());
                int start = e.path("start").asInt();
                String quote = d.content().substring(start, e.path("end").asInt());
                if (quote.isBlank()
                        || !PublicReferenceSearch.sha256(quote)
                                .equals(e.path("quoteSha256").asString()))
                    throw new IllegalStateException("Quote mismatch " + q.path("id").asString());
                evidence.add(new Evidence(d.id(), null, start, quote));
            }
            cases.add(
                    new Question(
                            q.path("id").asString(),
                            "extension",
                            evidence.size() == 1 ? "single" : "multiple",
                            "local",
                            q.path("topic").asString(),
                            q.path("question").asString(),
                            evidence));
        }
        if (cases.size() != 140 || cases.stream().mapToInt(q -> q.evidence.size()).sum() != 175)
            throw new IllegalStateException("Missing labels");
    }

    private static Position locate(List<Hit> ranked, Evidence e, boolean exact) {
        for (int i = 0; i < ranked.size(); i++) {
            var h = ranked.get(i);
            var c = h.chunk();
            if (exact && (!e.doc.equals(h.documentId()) || c.id().endsWith(":note"))) continue;
            if (exact && e.heading != null && !e.heading.equals(c.heading())) continue;
            int start = c.content().indexOf(e.text);
            if (start >= 0 && (!exact || e.start < 0 || start + c.startOffset() == e.start))
                return new Position(i + 1, start + e.text.length());
        }
        return new Position(0, 0);
    }

    private Ranking measure(Question q, int depth, String route, List<Hit> ranked) {
        var bodies = ranked.stream().map(h -> h.chunk().content()).toList();
        var packed = TokenBudgetContext.pack(bodies, BUDGETS);
        var windows = new ArrayList<Window>();
        for (int i = 0; i < BUDGETS.length; i++) {
            var s = packed.get(i);
            var parts = s.parts();
            windows.add(
                    new Window(
                            BUDGETS[i],
                            s.tokens(),
                            parts.size(),
                            parts.isEmpty() ? 0 : parts.getLast().length(),
                            s.truncated(),
                            s.exhausted()));
        }
        return new Ranking(
                q.id,
                q.split,
                q.kind,
                q.cohort,
                q.topic,
                depth,
                route,
                TokenBudgetContext.count(bodies.subList(0, Math.min(6, bodies.size()))),
                ranked.stream().map(h -> numbers.get(h.chunk().id())).toList(),
                q.evidence.stream().map(e -> locate(ranked, e, true)).toList(),
                q.evidence.stream().map(e -> locate(ranked, e, false)).toList(),
                windows);
    }

    private static List<Hit> prefix(List<Hit> hits, int depth) {
        return hits.subList(0, Math.min(hits.size(), depth));
    }

    // 每题只生成一次两个基础排名，按不同深度重算 RRF。每批首题与生产检索逐块交叉验证。
    static List<Hit> fuse(List<Hit> lexical, List<Hit> semantic, int depth) {
        var scores = new HashMap<String, Double>();
        var hits = new HashMap<String, Hit>();
        for (var ranked : List.of(lexical, semantic)) {
            for (int i = 0; i < ranked.size(); i++) {
                var h = ranked.get(i);
                var key = h.documentId() + ":" + h.version() + ":" + h.chunk().id();
                hits.put(key, h);
                scores.merge(key, 1.0 / (61 + i), Double::sum);
            }
        }
        var ordered =
                scores.keySet().stream()
                        .sorted(
                                Comparator.<String>comparingDouble(scores::get)
                                        .reversed()
                                        .thenComparing(Comparator.naturalOrder()))
                        .map(hits::get)
                        .toList();
        var sections = new HashMap<Section, Integer>();
        var result = new ArrayList<Hit>();
        var deferred = new ArrayList<Hit>();
        for (var h : ordered) {
            String heading = h.chunk().heading();
            var section =
                    new Section(
                            h.documentId(),
                            heading == null || heading.isBlank()
                                    ? h.chunk().id()
                                    : heading.strip());
            if (sections.merge(section, 1, Integer::sum) <= 2) result.add(h);
            else deferred.add(h);
        }
        result.addAll(deferred);
        return prefix(result, depth);
    }

    private void check(Question q, int depth, List<Hit> ranked) {
        var settings = new KnowledgeRetrievalSettings(60, depth, depth, 2);
        var metrics = new SimpleMeterRegistry();
        try {
            var actual =
                    new HybridKnowledgeSearch(corpus.vectors, metrics, settings)
                            .search(corpus.snapshots, corpus.hits, q.query, depth);
            if (!actual.stream()
                    .map(h -> h.chunk().id())
                    .toList()
                    .equals(ranked.stream().map(h -> h.chunk().id()).toList()))
                throw new IllegalStateException("Fusion drift " + q.id);
        } finally {
            metrics.close();
        }
    }

    private List<Ranking> run(int from, int to) {
        var rows = new ArrayList<Ranking>();
        for (int n = from; n < to; n++) {
            var q = cases.get(n);
            var lexical = KnowledgeText.rank(corpus.hits, q.query, 100);
            var semantic =
                    corpus.vectors.search(corpus.scopes, q.query, 100).stream()
                            .map(m -> Objects.requireNonNull(byId.get(m.chunkId())))
                            .toList();
            for (int depth : new int[] {30, 100}) {
                var a = prefix(lexical, depth);
                var b = prefix(semantic, depth);
                var c = fuse(a, b, depth);
                if (n == from) check(q, depth, c);
                rows.add(measure(q, depth, "bm25f", a));
                rows.add(measure(q, depth, "bge", b));
                rows.add(measure(q, depth, "hybrid", c));
            }
        }
        return rows;
    }

    List<Question> withNegatives() throws Exception {
        var cases = new ArrayList<>(this.cases);
        var base = KnowledgeCorpusFixture.load(JSON, KnowledgeCorpusFixture.RESOURCE);
        for (var q : base.path("cases")) {
            if (q.path("evidence").isEmpty())
                cases.add(
                        new Question(
                                q.path("id").asString(),
                                "negative",
                                "negative",
                                "negative",
                                "negative",
                                q.path("question").asString(),
                                List.of()));
        }
        if (cases.size() != 151) throw new IllegalStateException("Unexpected negative set");
        return List.copyOf(cases);
    }

    // 导出仅供本机复用的同池对照。先冻结两路排名，再定位所有完整引文及其原始偏移。
    private void pool(int from, int to, Path file) throws Exception {
        var cases = withNegatives();
        var rows = new ArrayList<Object>();
        var chunks = new TreeMap<Integer, Object>();
        // 预热一组，避免把分词器和 HTTP 客户端冷启动算作某个策略的额外开销。
        KnowledgeText.rank(corpus.hits, cases.get(from).query, 100);
        corpus.vectors.search(corpus.scopes, cases.get(from).query, 100);
        for (int i = from; i < to; i++) {
            var q = cases.get(i);
            long started = System.nanoTime();
            var lex = prefix(KnowledgeText.rank(corpus.hits, q.query, 100), 30);
            long middle = System.nanoTime();
            var vec =
                    corpus.vectors.search(corpus.scopes, q.query, 100).stream()
                            .limit(30)
                            .map(m -> Objects.requireNonNull(byId.get(m.chunkId())))
                            .toList();
            long fusion = System.nanoTime();
            var hybrid = fuse(lex, vec, 30);
            long finished = System.nanoTime();
            if (i == from) check(q, 30, hybrid);
            var ranks = new LinkedHashMap<String, List<Integer>>();
            var labels = new ArrayList<List<int[]>>();
            for (var e : q.evidence) labels.add(new ArrayList<>());
            var seen = new HashSet<Integer>();
            for (var route : Map.of("bm25f", lex, "bge", vec, "hybrid", hybrid).entrySet()) {
                var ids = new ArrayList<Integer>();
                for (var h : route.getValue()) {
                    var c = h.chunk();
                    int id = numbers.get(c.id());
                    ids.add(id);
                    if (!seen.add(id)) continue;
                    chunks.put(
                            id,
                            Map.of(
                                    "body",
                                    c.content(),
                                    "heading",
                                    Objects.toString(c.heading(), "")));
                    for (int j = 0; j < q.evidence.size(); j++) {
                        var e = q.evidence.get(j);
                        var p = locate(List.of(h), e, true);
                        if (p.rank > 0)
                            labels.get(j).add(new int[] {id, p.end - e.text.length(), p.end});
                    }
                }
                ranks.put(route.getKey(), ids);
            }
            rows.add(
                    Map.of(
                            "id",
                            q.id,
                            "cohort",
                            q.cohort,
                            "query",
                            q.query,
                            "ranks",
                            ranks,
                            "labels",
                            labels,
                            "nanos",
                            List.of(middle - started, fusion - middle, finished - fusion)));
        }
        Files.writeString(
                file,
                JSON.writeValueAsString(
                        Map.of("fixture", fixture, "rows", rows, "chunks", chunks)));
        System.out.println("pool=" + rows.size());
    }

    public static void main(String[] args) throws Exception {
        String variant = args[0];
        var eval = new GlobalTokenBudget(variant);
        if (args[1].equals("check")) {
            var grouped = eval.corpus.hits.stream().collect(Collectors.groupingBy(Hit::documentId));
            var missed =
                    eval.cases.stream()
                            .filter(
                                    q ->
                                            q.evidence.stream()
                                                    .anyMatch(
                                                            e ->
                                                                    locate(
                                                                                            grouped
                                                                                                    .get(
                                                                                                            e.doc),
                                                                                            e,
                                                                                            true)
                                                                                    .rank
                                                                            == 0))
                            .map(Question::id)
                            .toList();
            System.out.println(
                    JSON.writeValueAsString(
                            Map.of(
                                    "questions",
                                    eval.cases.size(),
                                    "notExtractable",
                                    missed,
                                    "fixtureSha256",
                                    eval.fixture)));
            return;
        }
        eval.corpus.requireComplete();
        if (args[1].equals("pool")) {
            eval.pool(Integer.parseInt(args[2]), Integer.parseInt(args[3]), Path.of(args[4]));
            return;
        }
        var rows = eval.run(Integer.parseInt(args[1]), Integer.parseInt(args[2]));
        Files.writeString(
                Path.of(args[3]),
                JSON.writeValueAsString(
                        Map.of(
                                "variant",
                                variant,
                                "fixtureSha256",
                                eval.fixture,
                                "corpusSha256",
                                eval.corpus.digest,
                                "documents",
                                eval.corpus.documents.size(),
                                "chunks",
                                eval.byId.size(),
                                "rows",
                                rows)));
        System.out.println(variant + " rankings=" + rows.size());
    }
}
