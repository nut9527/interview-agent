package cn.edu.whu.zhizhida.knowledge;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.*;

import cn.edu.whu.zhizhida.knowledge.GlobalLibraryScanner.Scan;
import cn.edu.whu.zhizhida.knowledge.GlobalLibraryScanner.Source;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.FileTime;
import java.util.List;
import java.util.Map;
import java.util.stream.Collectors;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

class GlobalLibraryScannerTest {
    @TempDir Path root;

    private final KnowledgeDocumentImporter importer = new KnowledgeDocumentImporter();

    private static Map<String, String> hashes(Scan scan) {
        return scan.changed().stream().collect(Collectors.toMap(Source::key, Source::rawHash));
    }

    private GlobalLibraryScanner filesOnly() {
        var library = mock(ReferenceLibrary.class);
        when(library.entries()).thenReturn(List.of());
        return new GlobalLibraryScanner(library, importer);
    }

    @Test
    void renameReusesEmbeddingAndPgOutageStillPublishesText() throws Exception {
        String text = "GlobalRenameMarker 文档正文";
        String hash = PublicReferenceSearch.sha256(text);
        var store = mock(GlobalLibraryStore.class);
        when(store.known()).thenReturn(Map.of("file:one", hash));
        for (String name : List.of("first", "second")) {
            var meta =
                    new GlobalLibraryStore.Meta(
                            name, "topic", name + ".txt", null, null, List.of());
            var doc = new GlobalLibraryStore.Doc("file:one", hash, meta, text);
            when(store.documents()).thenReturn(List.of(doc));
            var index =
                    new GlobalLibrary.Index(
                            "test",
                            docs -> {
                                assertThat(docs.getFirst().sha256()).isEqualTo(hash);
                                throw new IllegalStateException("pgvector offline");
                            },
                            (d, hits) -> {},
                            metrics -> null);
            try (var library = new GlobalLibrary(store, filesOnly(), root, root, index)) {
                library.synchronize(false);
                assertThat(library.health())
                        .containsEntry("mode", "bm25f")
                        .containsEntry("lastFailure", "pgvector: IllegalStateException")
                        .containsEntry("pending", 1);
                assertThat(library.search("GlobalRenameMarker", 1).references()).hasSize(1);
            }
        }
    }

    @Test
    void seedsComeFirstIncludingUnlinkedOriginalsAndSummaryOnlySources() throws Exception {
        var library = new ReferenceLibrary();
        var scanner = new GlobalLibraryScanner(library, importer);
        String article = library.preview("jg-rag-basis").content();
        Files.writeString(
                root.resolve("copy.md"),
                "\uFEFF" + article.replace("\r\n", "\n").replace("\n", "\r\n"));
        var scan = scanner.scan(root, Map.of());
        assertThat(scan.complete()).isTrue();
        assertThat(scan.failed()).isZero();
        assertThat(scan.changed()).hasSize(library.entries().size() + 1);
        assertThat(scan.changed().getFirst().key()).startsWith("seed:");
        var copy = scan.changed().getLast();
        assertThat(copy.key()).matches("file:[a-f0-9]{64}");
        var seeds = scan.changed().stream().collect(Collectors.toMap(Source::key, e -> e));
        assertThat(copy.contentHash()).isEqualTo(seeds.get("seed:jg-rag-basis").contentHash());
        assertThat(seeds.get("seed:book-spring5-jdbc").url()).isNull();
        assertThat(seeds.get("seed:redis-expire").content())
                .isEqualTo(seeds.get("seed:redis-expire").summary());
        var again = scanner.scan(root, hashes(scan));
        assertThat(again.unchanged()).isEqualTo(scan.changed().size());
        assertThat(again.changed()).isEmpty();
        assertThat(again.seen()).isEqualTo(scan.seen());
    }

    @Test
    void hiddenTreesAndUnsupportedFilesAreIgnoredAndOnlySafeLabelsLeaveScanner() throws Exception {
        var notes = Files.createDirectory(root.resolve("notes"));
        Files.writeString(
                notes.resolve("readme.MD"),
                "---\ntitle: \"缓存失效\"\ncategory: Java\ndescription: 过期机制\ntags:\n  - redis\n---\n\n正文\n");
        Files.writeString(root.resolve("second.txt"), "正文\r\n");
        Files.writeString(root.resolve("z.markdown"), "# 线程池\n\n工作队列。");
        Files.writeString(root.resolve("image.svg"), "irrelevant");
        Files.writeString(root.resolve(".hidden.md"), "hidden note");
        Files.writeString(
                Files.createDirectory(root.resolve(".git")).resolve("secret.md"), "hidden folder");
        var scan = filesOnly().scan(root, Map.of());
        assertThat(scan.failed()).isZero();
        assertThat(scan.ignored()).isEqualTo(3);
        assertThat(scan.changed())
                .extracting(Source::origin)
                .containsExactly("readme.MD", "second.txt", "z.markdown");
        var article = scan.changed().getFirst();
        assertThat(article.title()).isEqualTo("缓存失效");
        assertThat(article.topic()).isEqualTo("Java");
        assertThat(article.summary()).isEqualTo("过期机制");
        assertThat(article.url()).isNull();
        assertThat(article.content()).isEqualTo("正文");
        assertThat(article.contentHash()).isEqualTo(scan.changed().get(1).contentHash());
        assertThat(scan.changed().getLast().title()).isEqualTo("线程池");
        assertThat(scan.toString()).doesNotContain(root.toString(), "hidden note", "hidden folder");
    }

    @Test
    void checksBytesEvenForEqualSizeAndTimestampAndReusesBodyHashAcrossMoves() throws Exception {
        var scanner = filesOnly();
        var file = Files.writeString(root.resolve("a.md"), "# topic\n\nA");
        FileTime stamp = Files.getLastModifiedTime(file);
        var first = scanner.scan(root, Map.of());
        Files.writeString(file, "# topic\n\nB");
        Files.setLastModifiedTime(file, stamp);
        var changed = scanner.scan(root, hashes(first));
        var original = first.changed().getFirst();
        var edited = changed.changed().getFirst();
        assertThat(edited.key()).isEqualTo(original.key());
        assertThat(edited.rawHash()).isNotEqualTo(original.rawHash());
        assertThat(edited.contentHash()).isNotEqualTo(original.contentHash());

        Files.move(file, root.resolve("renamed.md"));
        var renamed = scanner.scan(root, hashes(changed));
        assertThat(renamed.seen()).doesNotContain(edited.key());
        assertThat(renamed.changed().getFirst().contentHash()).isEqualTo(edited.contentHash());
        assertThat(renamed.changed().getFirst().key()).isNotEqualTo(edited.key());
    }

    @Test
    void unchangedFilesSkipParsingAndBrokenSourcesAreNotMistakenForDeletions() throws Exception {
        var scanner = filesOnly();
        var file = Files.writeString(root.resolve("broken.txt"), "原有内容");
        var first = scanner.scan(root, Map.of());
        var parser = mock(KnowledgeDocumentImporter.class);
        var empty = mock(ReferenceLibrary.class);
        when(empty.entries()).thenReturn(List.of());
        var unchanged = new GlobalLibraryScanner(empty, parser).scan(root, hashes(first));
        assertThat(unchanged.unchanged()).isOne();
        verifyNoInteractions(parser);

        Files.write(file, new byte[] {(byte) 0xFF});
        Files.writeString(root.resolve("empty.md"), "---\ntitle: No body\n---\n# 标题\n");
        Files.writeString(root.resolve("oversized.md"), "a".repeat(400001));
        Files.writeString(root.resolve("valid.md"), "---\n普通分割线\n---\n正文");
        var attempted = scanner.scan(root, hashes(first));
        assertThat(attempted.complete()).isTrue();
        assertThat(attempted.failed()).isEqualTo(3);
        assertThat(attempted.seen()).hasSize(4).containsAll(first.seen());
        assertThat(attempted.changed())
                .singleElement()
                .extracting(Source::content)
                .isEqualTo("---\n普通分割线\n---\n正文");
        assertThat(scanner.scan(root.resolve("missing"), hashes(first)).complete()).isFalse();
        assertThat(scanner.scan(null, hashes(first)).complete()).isFalse();
    }

    @Test
    void parsesBinaryDocumentsWithoutWritingToTheInputFolder() throws Exception {
        var pdf = KnowledgeImportFixtures.pdf(false, false, 2);
        var docx = KnowledgeImportFixtures.docx("正文", true);
        Files.write(root.resolve("two.pdf"), pdf);
        Files.write(root.resolve("one.docx"), docx);
        var scan = filesOnly().scan(root, Map.of());
        assertThat(scan.failed()).isZero();
        assertThat(scan.changed()).hasSize(2);
        assertThat(scan.changed().getFirst().content()).contains("正文", "中间表格");
        assertThat(scan.changed().getLast().content()).contains("Page 1", "Page 2");
        assertThat(Files.readAllBytes(root.resolve("two.pdf"))).isEqualTo(pdf);
        assertThat(Files.readAllBytes(root.resolve("one.docx"))).isEqualTo(docx);
        try (var files = Files.list(root)) {
            assertThat(files).hasSize(2);
        }
    }
}
