package cn.edu.whu.zhizhida.knowledge;

import cn.edu.whu.zhizhida.interview.api.KnowledgeSnapshot;
import cn.edu.whu.zhizhida.knowledge.api.KnowledgeDocument.Chunk;
import cn.edu.whu.zhizhida.knowledge.api.KnowledgeDocument.Hit;
import cn.edu.whu.zhizhida.knowledge.domain.KnowledgeText;
import io.micrometer.core.instrument.MeterRegistry;
import io.micrometer.core.instrument.simple.SimpleMeterRegistry;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.text.Normalizer;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HexFormat;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.LongAdder;
import java.util.stream.Collectors;

/** 只读公共快照。入口不接受资料范围，无法调用个人库的仓储、检索或索引。 */
final class PublicReferenceSearch implements PublicQueries {
    record Reference(String title, String url, String summary) {}

    record Result(String mode, List<Reference> references) {}

    interface IndexBuilder {
        HybridKnowledgeSearch build(
                List<KnowledgeSnapshot> documents, List<Hit> hits, MeterRegistry metrics);
    }

    private final IndexBuilder builder;
    private final int catalogSize;
    private final Map<String, PublicSourceRanking.Document> references = new HashMap<>();
    private final boolean global;
    private final List<Hit> notes = new ArrayList<>();
    private final List<KnowledgeSnapshot> documents;
    private final List<Hit> hits;
    private final Map<String, List<Hit>> passages;
    private final SimpleMeterRegistry metrics = new SimpleMeterRegistry();
    private final LongAdder hybridQueries = new LongAdder();
    private final LongAdder fallbacks = new LongAdder();
    private volatile HybridKnowledgeSearch hybrid;

    PublicReferenceSearch(ReferenceLibrary library, IndexBuilder builder) throws IOException {
        this.builder = builder;
        global = false;
        catalogSize = library.entries().size();
        var snapshots = new ArrayList<KnowledgeSnapshot>();
        var candidates = new ArrayList<Hit>();
        for (var entry : library.entries()) {
            // 延伸阅读协议只接受有 HTTPS 来源的资料。没有来源链接的原文仍可由用户预览并导入。
            if (entry.url() == null) continue;
            String id = "public:" + entry.id();
            var reference = new Reference(entry.referenceTitle(), entry.url(), entry.summary());
            references.put(
                    id,
                    new PublicSourceRanking.Document(
                            reference, entry.sourceLabel(), entry.terms()));
            String heading = reference.title() + " " + String.join(" ", entry.terms());
            String content = library.content(entry);
            // 摘要也作为检索片段，原有关键词仅供召回，不附加到任何返回正文中。
            var note =
                    new Chunk(
                            id + ":note",
                            0,
                            heading,
                            0,
                            entry.summary().length(),
                            1,
                            1,
                            entry.summary());
            var noteHit = new Hit(id, heading, entry.sourceName(), 1, note, 0);
            notes.add(noteHit);
            candidates.add(noteHit);
            if (entry.resource() != null) {
                KnowledgeText.split(id, 1, content).stream()
                        .filter(KnowledgeText::isEvidence)
                        .forEach(
                                c ->
                                        candidates.add(
                                                new Hit(
                                                        id,
                                                        entry.title(),
                                                        entry.sourceName(),
                                                        1,
                                                        c,
                                                        0)));
            }
            var digest = sha256(heading + "\n" + entry.summary() + "\n" + content);
            snapshots.add(
                    new KnowledgeSnapshot(
                            id, entry.title(), entry.sourceName(), 1, digest, content, List.of()));
        }
        documents = List.copyOf(snapshots);
        hits = List.copyOf(candidates);
        passages = Map.of();
    }

    /** 资料与切块先发布词项快照，再按已完成的代际参与向量召回。 */
    PublicReferenceSearch(List<GlobalLibraryStore.Doc> docs) {
        builder = null;
        global = true;
        catalogSize = docs.size();
        var snapshots = new ArrayList<KnowledgeSnapshot>();
        var candidates = new ArrayList<Hit>();
        for (var doc : docs) {
            var m = doc.meta();
            String id = doc.id();
            String url = m.url() == null ? "/knowledge?reference=global-" + doc.hash() : m.url();
            references.put(id, PublicSourceRanking.Document.from(doc, url));
            String heading = (m.title() + " " + String.join(" ", m.terms())).strip();
            if (m.summary() != null && !m.summary().isBlank()) {
                var note =
                        new Chunk(
                                id + ":note",
                                0,
                                heading,
                                0,
                                m.summary().length(),
                                1,
                                1,
                                m.summary());
                var hit = new Hit(id, heading, m.origin(), 1, note, 0);
                notes.add(hit);
                candidates.add(hit);
            }
            if (!doc.content().equals(m.summary())) {
                KnowledgeText.split(id, 1, doc.content()).stream()
                        .filter(KnowledgeText::isEvidence)
                        .forEach(c -> candidates.add(new Hit(id, m.title(), m.origin(), 1, c, 0)));
            }
            // 无摘要时向量只使用正文中的分块，文件改名不影响向量输入。
            String digest =
                    m.summary() == null || m.summary().isBlank()
                            ? doc.hash()
                            : sha256(heading + "\n" + m.summary() + "\n" + doc.content());
            snapshots.add(
                    new KnowledgeSnapshot(
                            id, m.title(), m.origin(), 1, digest, doc.content(), List.of()));
        }
        documents = List.copyOf(snapshots);
        hits = List.copyOf(candidates);
        // 只引用本次发布的快照。切换资料库时与排名索引一起替换。
        passages =
                hits.stream()
                        .filter(h -> h.chunk().ordinal() > 0)
                        .collect(Collectors.groupingBy(Hit::documentId));
    }

    List<KnowledgeSnapshot> snapshots() {
        return documents;
    }

    List<Hit> candidates() {
        return hits;
    }

    void enableHybrid(java.util.function.Function<MeterRegistry, HybridKnowledgeSearch> create) {
        if (hybrid == null) hybrid = create.apply(metrics);
    }

    static String sha256(String text) {
        try {
            return HexFormat.of()
                    .formatHex(
                            MessageDigest.getInstance("SHA-256")
                                    .digest(text.getBytes(StandardCharsets.UTF_8)));
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException(e);
        }
    }

    public boolean needsIndex() {
        return builder != null && hybrid == null;
    }

    // 在独立存储中完成全部索引后再发布，构建失败时保留可用的词项检索。
    public void buildIndex() {
        if (needsIndex()) hybrid = builder.build(documents, hits, metrics);
    }

    public Result search(String query, int topK) {
        if (query == null || query.isBlank() || query.length() > 300 || topK < 1 || topK > 3) {
            throw new IllegalArgumentException("Invalid public reference query");
        }
        String text = Normalizer.normalize(query, Normalizer.Form.NFKC).strip();
        if (text.length() > 300) throw new IllegalArgumentException("Query too long");
        var engine = hybrid;
        if (engine != null) {
            var ranked = engine.searchPublic(documents, hits, text, 30);
            if (ranked.fallback()) fallbacks.increment();
            else hybridQueries.increment();
            return result(ranked.fallback() ? "bm25f" : "hybrid", ranked.hits(), text, topK);
        }
        return result("bm25f", KnowledgeText.rank(hits, text, 30), text, topK);
    }

    private Result result(String mode, List<Hit> ranked, String query, int topK) {
        return new Result(
                mode,
                selection(ranked, query, topK).sources().stream()
                        .limit(topK)
                        .map(
                                source -> {
                                    var ref = references.get(source.id()).ref();
                                    return new Reference(ref.title(), ref.url(), source.summary());
                                })
                        .toList());
    }

    List<PublicSourceRanking.Source> select(List<Hit> ranked, String query) {
        return selection(ranked, query, 3).sources();
    }

    List<Hit> supplemental(List<Hit> ranked, String query) {
        return selection(ranked, query, 3).supplemental();
    }

    private PublicSourceRanking.Selection selection(List<Hit> ranked, String query, int topK) {
        return new PublicSourceRanking(query)
                .select(ranked, references, global, notes, passages, Math.min(topK, 3));
    }

    public Map<String, Object> health() {
        var vectors =
                metrics.find("knowledge.retrieval.candidates").tag("path", "vector").summary();
        return Map.of(
                "mode",
                hybrid == null ? "bm25f" : "hybrid",
                "documents",
                catalogSize,
                "linkedDocuments",
                references.size(),
                "chunks",
                hits.size(),
                "hybridQueries",
                hybridQueries.sum(),
                "fallbacks",
                fallbacks.sum(),
                "vectorCandidates",
                vectors == null ? 0L : (long) vectors.totalAmount());
    }

    @Override
    public void close() {
        metrics.close();
    }
}
