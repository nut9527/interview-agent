package cn.edu.whu.zhizhida.knowledge;

import cn.edu.whu.zhizhida.ai.KnowledgeVectorConfiguration;
import cn.edu.whu.zhizhida.ai.api.GlobalVectors;
import cn.edu.whu.zhizhida.ai.api.KnowledgeVectors;
import cn.edu.whu.zhizhida.interview.api.KnowledgeSnapshot;
import cn.edu.whu.zhizhida.knowledge.api.KnowledgeDocument.Hit;
import cn.edu.whu.zhizhida.knowledge.domain.KnowledgeText;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.*;
import java.util.stream.Collectors;
import org.postgresql.ds.PGSimpleDataSource;
import tools.jackson.databind.json.JsonMapper;

/** 只在临时离线容器内使用。两种分块读取同一份已规范化的只读快照，向量代际隔离。 */
final class GlobalBudgetCorpus {
    static final JsonMapper JSON = new JsonMapper();
    private static final Path SNAPSHOT = Path.of("/tmp/global-docs.json");
    final List<GlobalLibraryStore.Doc> documents;
    final List<KnowledgeSnapshot> snapshots;
    final List<KnowledgeVectors.Scope> scopes;
    final List<Hit> hits;
    final GlobalVectors vectors;
    final String digest;

    private static void prepare() throws Exception {
        var scanner =
                new GlobalLibraryScanner(new ReferenceLibrary(), new KnowledgeDocumentImporter());
        var scan = scanner.scan(Path.of("/library"), Map.of());
        if (!scan.complete() || scan.failed() != 0)
            throw new IllegalStateException("Incomplete global corpus");
        // 与 GlobalLibraryStore.ACTIVE 相同，内容相同时取 source_key 降序的第一条。
        var unique = new LinkedHashMap<String, GlobalLibraryStore.Doc>();
        var ordered =
                scan.changed().stream()
                        .sorted(Comparator.comparing(GlobalLibraryScanner.Source::key).reversed())
                        .toList();
        for (var s : ordered) {
            var meta =
                    new GlobalLibraryStore.Meta(
                            s.title(), s.topic(), s.origin(), s.url(), s.summary(), s.terms());
            unique.putIfAbsent(
                    s.contentHash(),
                    new GlobalLibraryStore.Doc(s.key(), s.contentHash(), meta, s.content()));
        }
        long seeds = ordered.stream().filter(s -> s.key().startsWith("seed:")).count();
        if (unique.size() != 508 || ordered.size() != 514 || seeds != 35)
            throw new IllegalStateException("Expected the original 508-document snapshot");
        String data = JSON.writeValueAsString(unique.values());
        Files.writeString(SNAPSHOT, data);
        System.out.println(
                JSON.writeValueAsString(
                        Map.of(
                                "sources",
                                ordered.size(),
                                "seeds",
                                seeds,
                                "documents",
                                unique.size(),
                                "characters",
                                unique.values().stream().mapToLong(d -> d.content().length()).sum(),
                                "sha256",
                                PublicReferenceSearch.sha256(data))));
    }

    GlobalBudgetCorpus(String variant) throws Exception {
        if (!Set.of("old", "new").contains(variant)) throw new IllegalArgumentException();
        String data = Files.readString(SNAPSHOT);
        digest = PublicReferenceSearch.sha256(data);
        documents = List.of(JSON.readValue(data, GlobalLibraryStore.Doc[].class));
        try (var search = new PublicReferenceSearch(documents)) {
            snapshots = search.snapshots();
            hits = search.candidates();
        }
        scopes =
                snapshots.stream()
                        .map(s -> new KnowledgeVectors.Scope(s.id(), s.version(), s.sha256()))
                        .toList();
        if (scopes.size() != 508 || ("new".equals(variant) && hits.size() != 12139))
            throw new IllegalStateException("Unexpected candidate set");
        var pg = new PGSimpleDataSource();
        pg.setServerNames(new String[] {"pgvector"});
        pg.setDatabaseName("agent_vectors");
        pg.setUser(System.getenv("PGUSER"));
        pg.setPassword(System.getenv("PGPASSWORD"));
        pg.setConnectTimeout(3);
        pg.setSocketTimeout(15);
        vectors =
                KnowledgeVectorConfiguration.globalEmbeddings(
                                "http://127.0.0.1:18093/v1",
                                "bge-small-zh-v1.5-q",
                                "budget-" + variant,
                                512,
                                pg,
                                0.55)
                        .create();
    }

    void requireComplete() {
        if (!vectors.published(scopes)
                .equals(
                        scopes.stream()
                                .map(KnowledgeVectors.Scope::documentId)
                                .collect(Collectors.toSet())))
            throw new IllegalStateException("Unpublished global vectors");
    }

    private void index(int start, int stop) {
        var byDoc = hits.stream().collect(Collectors.groupingBy(Hit::documentId));
        var ready = vectors.published(scopes);
        for (var s : scopes.subList(start, stop)) {
            if (!ready.contains(s.documentId())) {
                vectors.index(
                        s,
                        byDoc.get(s.documentId()).stream()
                                .map(Hit::chunk)
                                .map(
                                        c ->
                                                new KnowledgeVectors.Fragment(
                                                        c.id(), KnowledgeText.embeddingText(c)))
                                .toList());
            }
        }
        if (stop == scopes.size()) requireComplete();
        System.out.println("indexedThrough=" + stop + " chunks=" + hits.size());
    }

    public static void main(String[] args) throws Exception {
        if (args[0].equals("prepare")) prepare();
        else
            new GlobalBudgetCorpus(args[0])
                    .index(Integer.parseInt(args[1]), Integer.parseInt(args[2]));
    }
}
