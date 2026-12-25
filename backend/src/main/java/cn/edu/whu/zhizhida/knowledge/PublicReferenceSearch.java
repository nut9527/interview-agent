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
import java.util.Comparator;
import java.util.HashMap;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.atomic.LongAdder;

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
    private final Map<String, Reference> references = new HashMap<>();
    private final List<Hit> notes = new ArrayList<>();
    private final List<KnowledgeSnapshot> documents;
    private final List<Hit> hits;
    private final SimpleMeterRegistry metrics = new SimpleMeterRegistry();
    private final LongAdder hybridQueries = new LongAdder();
    private final LongAdder fallbacks = new LongAdder();
    private volatile HybridKnowledgeSearch hybrid;

    PublicReferenceSearch(ReferenceLibrary library, IndexBuilder builder) throws IOException {
        this.builder = builder;
        catalogSize = library.entries().size();
        var snapshots = new ArrayList<KnowledgeSnapshot>();
        var candidates = new ArrayList<Hit>();
        for (var entry : library.entries()) {
            // 延伸阅读协议只接受有 HTTPS 来源的资料。没有来源链接的原文仍可由用户预览并导入。
            if (entry.url() == null) continue;
            String id = "public:" + entry.id();
            var reference = new Reference(entry.referenceTitle(), entry.url(), entry.summary());
            references.put(id, reference);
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
    }

    /** 资料与切块先发布词项快照，再按已完成的代际参与向量召回。 */
    PublicReferenceSearch(List<GlobalLibraryStore.Doc> docs) {
        builder = null;
        catalogSize = docs.size();
        var snapshots = new ArrayList<KnowledgeSnapshot>();
        var candidates = new ArrayList<Hit>();
        for (var doc : docs) {
            var m = doc.meta();
            String id = doc.id();
            String url = m.url() == null ? "/knowledge?reference=global-" + doc.hash() : m.url();
            references.put(id, new Reference(m.title(), url, m.summary()));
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
        // MCP 返回的是来源摘要。按来源去重后，在片段排名基础上融合摘要 BM25F，
        // 避免长文中偶然出现的通用词挤掉与问题直接相关的短文档。
        var scores = new LinkedHashMap<String, Double>();
        for (var hit : ranked) scores.putIfAbsent(hit.documentId(), 1.0 / (10 + scores.size()));
        var topics = KnowledgeText.rank(notes, query, notes.size());
        var supported = new java.util.HashSet<String>();
        for (int i = 0; i < topics.size(); i++) {
            String id = topics.get(i).documentId();
            supported.add(id);
            // 展示的是摘要和链接，让直接匹配摘要的头部结果优先于正文中的零散匹配。
            double bonus = 1.0 / (5 + i);
            scores.computeIfPresent(id, (key, score) -> score + bonus);
        }
        // 摘要未覆盖的细节允许命中正文。长问题至少需要两个词项出现在同一片段，
        // 不能仅凭一个偶合的中文二元词或最近邻为无关问题推荐来源。
        var tokens = KnowledgeText.tokens(query);
        if (!tokens.isEmpty()) {
            for (var hit : ranked) {
                if (supported.contains(hit.documentId())) continue;
                String body =
                        (hit.chunk().heading() + " " + hit.chunk().content())
                                .toLowerCase(Locale.ROOT);
                if (tokens.stream().filter(body::contains).limit(2).count()
                        >= Math.min(tokens.size(), 2)) {
                    supported.add(hit.documentId());
                }
            }
        }
        return new Result(
                mode,
                scores.keySet().stream()
                        .filter(supported::contains)
                        // 仅在证据足够的候选中优先完整标题匹配，避免通用词命中摘要挤掉同名正文。
                        .sorted(
                                Comparator.comparing((String id) -> exactTitle(id, query))
                                        .thenComparing(scores::get)
                                        .reversed())
                        .limit(topK)
                        .map(id -> reference(id, ranked, tokens))
                        .toList());
    }

    private boolean exactTitle(String id, String query) {
        String title = references.get(id).title();
        return title != null
                && Normalizer.normalize(title, Normalizer.Form.NFKC)
                        .strip()
                        .equalsIgnoreCase(query);
    }

    private Reference reference(String id, List<Hit> ranked, List<String> tokens) {
        var ref = references.get(id);
        if (ref.url().startsWith("https://")) return ref;
        var hit = ranked.stream().filter(h -> h.documentId().equals(id)).findFirst().orElseThrow();
        String body = hit.chunk().content().replaceAll("\\s+", " ").strip();
        String lower = body.toLowerCase(Locale.ROOT);
        int at = tokens.stream().mapToInt(lower::indexOf).filter(i -> i >= 0).min().orElse(0);
        int start = Math.max(0, at - 80);
        if (start > 0 && Character.isLowSurrogate(body.charAt(start))) start--;
        int end = Math.min(body.length(), start + 360);
        if (end < body.length() && Character.isLowSurrogate(body.charAt(end))) end--;
        return new Reference(
                ref.title(),
                ref.url(),
                (start > 0 ? "…" : "")
                        + body.substring(start, end)
                        + (end < body.length() ? "…" : ""));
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
