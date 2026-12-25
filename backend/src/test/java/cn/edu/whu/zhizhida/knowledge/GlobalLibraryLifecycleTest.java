package cn.edu.whu.zhizhida.knowledge;

import static org.assertj.core.api.Assertions.*;
import static org.awaitility.Awaitility.await;
import static org.mockito.Mockito.*;

import cn.edu.whu.zhizhida.ai.api.KnowledgeVectors;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.*;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import tools.jackson.databind.json.JsonMapper;

class GlobalLibraryLifecycleTest {
    @TempDir Path dir;
    private final GlobalLibraryStore store = mock(GlobalLibraryStore.class);

    private GlobalLibrary library(GlobalLibrary.Index index) {
        var seeds = mock(ReferenceLibrary.class);
        when(seeds.entries()).thenReturn(List.of());
        var scanner = new GlobalLibraryScanner(seeds, new KnowledgeDocumentImporter());
        return new GlobalLibrary(store, scanner, dir, dir.resolve(".control"), index);
    }

    private static GlobalLibraryStore.Doc doc(String word) {
        var meta = new GlobalLibraryStore.Meta(word, "topic", "notes.md", null, null, List.of());
        String text = word + " 示例正文";
        return new GlobalLibraryStore.Doc(
                "file:" + word, PublicReferenceSearch.sha256(text), meta, text);
    }

    @Test
    void warmupAndDryScanDoNotClaimJobsOrPublishPendingChanges() throws Exception {
        try (var lib = library(null)) {
            assertThat(lib.health())
                    .containsEntry("mode", "starting")
                    .containsEntry("vectorsEnabled", false);
            assertThatThrownBy(() -> lib.search("cache", 1))
                    .isInstanceOf(IllegalStateException.class);
            lib.drain(0);
            verifyNoInteractions(store);
        }
        Files.writeString(dir.resolve("source.md"), "旧文章内容");
        when(store.documents()).thenReturn(List.of(doc("cache")));
        when(store.known()).thenReturn(Map.of("file:old", "old"));
        try (var lib = library(null)) {
            lib.synchronize(false);
            lib.drain(0);
            lib.synchronize(true);
            assertThat(lib.health())
                    .containsEntry("dryRun", true)
                    .containsEntry("added", 1)
                    .containsEntry("removed", 1L)
                    .containsEntry("files", 1L);
            verify(store, times(1)).apply(anyLong(), any());
            verify(store, never()).claim(any());
            assertThat(lib.search("cache", 1).references()).hasSize(1);
        }
    }

    @Test
    void pendingLeasesFailedJobsAndPublishedGenerationsAreReconciled() throws Exception {
        var active = doc("ready");
        var failed = doc("failed");
        var waiting = doc("waiting");
        when(store.documents()).thenReturn(List.of(active, failed, waiting));
        when(store.known()).thenReturn(Map.of("a", "a", "b", "b", "c", "c"));
        var offline = new AtomicBoolean(true);
        var writes = new AtomicInteger();
        var vectors = mock(KnowledgeVectors.class);
        var index =
                new GlobalLibrary.Index(
                        "test",
                        docs -> {
                            if (offline.getAndSet(false)) throw new IllegalStateException();
                            return Set.of(active.id());
                        },
                        (snapshot, hits) -> {
                            assertThat(snapshot.id()).isEqualTo(waiting.id());
                            assertThat(hits).hasSize(1);
                            if (writes.incrementAndGet() == 1) throw new IllegalStateException();
                        },
                        metrics -> new HybridKnowledgeSearch(vectors, metrics));
        try (var lib = library(index)) {
            lib.synchronize(false);
            assertThat(lib.health())
                    .containsEntry("lastFailure", "pgvector: IllegalStateException");
            var failedKey =
                    PublicReferenceSearch.sha256(failed.id() + "\n" + failed.hash() + "\ntest");
            var pendingKey =
                    PublicReferenceSearch.sha256(waiting.id() + "\n" + waiting.hash() + "\ntest");
            when(store.states()).thenReturn(Map.of(failedKey, "FAILED"));
            var lease = new GlobalLibraryStore.Lease(pendingKey, "owner");
            when(store.claim(pendingKey))
                    .thenReturn(Optional.empty())
                    .thenReturn(Optional.of(lease));
            when(store.finish(lease, true)).thenReturn(false, true);
            lib.synchronize(false);
            assertThat(lib.health())
                    .containsEntry("ready", 1)
                    .containsEntry("failed", 1)
                    .containsEntry("pending", 1)
                    .containsEntry("lastFailure", "")
                    .containsEntry("mode", "hybrid");
            lib.drain(1);
            verify(store, never()).claim(any());
            lib.drain(0);
            assertThat(writes.get()).isZero();
            lib.drain(0);
            verify(store).finish(lease, false);
            assertThat(lib.health())
                    .containsEntry("lastFailure", "embedding: IllegalStateException");
            lib.drain(0);
            assertThat(lib.health()).containsEntry("embeddings", 0L).containsEntry("pending", 1);
            lib.drain(2);
            assertThat(lib.health())
                    .containsEntry("embeddings", 1L)
                    .containsEntry("ready", 2)
                    .containsEntry("pending", 0);
            verify(store, never()).claim(failedKey);
            verify(store, times(4)).claim(pendingKey);
        }
    }

    @Test
    void aNewRevisionDropsRemovedDocumentsAndAnEmptyIndexHasNoWork() throws Exception {
        var current = doc("versionone");
        when(store.documents()).thenReturn(List.of(current)).thenReturn(List.of());
        when(store.known()).thenReturn(Map.of("x", "one"));
        var index =
                new GlobalLibrary.Index(
                        "test", docs -> Set.of(), (d, h) -> fail("no writes"), m -> null);
        try (var lib = library(index)) {
            lib.synchronize(false);
            assertThat(lib.search("versionone", 1).references()).hasSize(1);
            when(store.revision()).thenReturn(2L);
            lib.synchronize(false);
            lib.drain(0);
            assertThat(lib.health()).containsEntry("documents", 0).containsEntry("revision", 2L);
            assertThat(lib.search("versionone", 1).references()).isEmpty();
            verify(store, never()).claim(any());
        }
    }

    @Test
    void retryAcknowledgementSurvivesRestartAndLaterScanIsReadOnly() throws Exception {
        var control = Files.createDirectory(dir.resolve(".control"));
        var request = control.resolve("request");
        var status = control.resolve("status.json");
        String retry = "retry " + UUID.randomUUID();
        Files.writeString(request, retry);
        Files.writeString(status, "{broken");
        try (var lib = library(null)) {
            lib.start();
            waitForReceipt(status, retry, false);
            verify(store).retry();
        }
        try (var lib =
                library(
                        new GlobalLibrary.Index(
                                "test", d -> Set.of(), (d, h) -> fail("no writes"), m -> null))) {
            lib.start();
            await().atMost(Duration.ofSeconds(12))
                    .until(() -> lib.health().containsKey("scannedAt"));
            verify(store, times(1)).retry();
            String scan = "scan " + UUID.randomUUID();
            Files.writeString(request, scan);
            waitForReceipt(status, scan, true);
            verify(store, times(2)).apply(anyLong(), any());
            String sync = "sync " + UUID.randomUUID();
            Files.writeString(request, sync);
            waitForReceipt(status, sync, false);
            verify(store, times(3)).apply(anyLong(), any());
        }
    }

    private static void waitForReceipt(Path status, String request, boolean dry) {
        var mapper = new JsonMapper();
        await().atMost(Duration.ofSeconds(15))
                .ignoreExceptions()
                .until(
                        () -> {
                            var json = mapper.readTree(Files.readString(status));
                            return request.equals(json.path("request").asString())
                                    && json.path("dryRun").asBoolean() == dry;
                        });
    }
}
