package cn.edu.whu.zhizhida.knowledge;

import static org.assertj.core.api.Assertions.*;
import static org.mockito.Mockito.*;

import cn.edu.whu.zhizhida.ai.api.KnowledgeVectors;
import cn.edu.whu.zhizhida.common.BusinessException;
import cn.edu.whu.zhizhida.knowledge.domain.KnowledgeText;
import io.micrometer.core.instrument.simple.SimpleMeterRegistry;
import java.time.Duration;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.stream.IntStream;
import org.junit.jupiter.api.Test;

class PublicFallbackTest {
    private static List<GlobalLibraryStore.Doc> docs() {
        return IntStream.range(0, 5)
                .mapToObj(
                        i -> {
                            String text = "cache scope " + i;
                            var meta =
                                    new GlobalLibraryStore.Meta(
                                            "test " + i, "topic", "local", null, null, List.of());
                            return new GlobalLibraryStore.Doc(
                                    "file:" + i, PublicReferenceSearch.sha256(text), meta, text);
                        })
                .toList();
    }

    @Test
    void aVectorOutageReusesTheSingleLexicalRankingAndRecoversOnTheNextRequest() {
        var vectors = mock(KnowledgeVectors.class);
        when(vectors.search(anyList(), anyString(), anyInt()))
                .thenThrow(new IllegalStateException("unavailable"))
                .thenReturn(List.of());
        try (var index = new PublicReferenceSearch(docs())) {
            var expected = index.search("cache", 3);
            index.enableHybrid(metrics -> new HybridKnowledgeSearch(vectors, metrics));
            try (var text = mockStatic(KnowledgeText.class, CALLS_REAL_METHODS)) {
                assertThat(index.search("cache", 3)).isEqualTo(expected);
                text.verify(() -> KnowledgeText.rank(index.candidates(), "cache", 30), times(1));
            }
            assertThat(index.search("cache", 3).mode()).isEqualTo("hybrid");
            assertThat(index.health())
                    .containsEntry("fallbacks", 1L)
                    .containsEntry("hybridQueries", 1L);
        }
    }

    @Test
    void smallerHybridDepthDoesNotRestrictFallbackOrWidenHealthyResults() {
        var vectors = mock(KnowledgeVectors.class);
        when(vectors.search(anyList(), anyString(), anyInt()))
                .thenReturn(List.of())
                .thenThrow(new IllegalStateException("unavailable"));
        try (var index = new PublicReferenceSearch(docs())) {
            var expected = index.search("cache", 3);
            index.enableHybrid(
                    metrics ->
                            new HybridKnowledgeSearch(
                                    vectors,
                                    metrics,
                                    new KnowledgeRetrievalSettings(60, 1, 30, 2)));
            assertThat(index.search("cache", 3).references()).hasSize(1);
            assertThat(index.search("cache", 3)).isEqualTo(expected);
            assertThat(expected.references()).hasSize(3);
        }
    }

    @Test
    void directSearchRetainsTheStrictErrorContract() {
        var vectors = mock(KnowledgeVectors.class);
        when(vectors.search(anyList(), anyString(), anyInt()))
                .thenThrow(new IllegalStateException("down"));
        var metrics = new SimpleMeterRegistry();
        try (var index = new PublicReferenceSearch(docs())) {
            var search = new HybridKnowledgeSearch(vectors, metrics);
            assertThatThrownBy(
                            () -> search.search(index.snapshots(), index.candidates(), "cache", 3))
                    .isInstanceOf(BusinessException.class)
                    .hasCauseInstanceOf(IllegalStateException.class);
        } finally {
            metrics.close();
        }
    }

    @Test
    void slowPublicLookupIsInterruptedAndTheNextQueryCanRecover() throws Exception {
        var vectors = mock(KnowledgeVectors.class);
        var interrupted = new CountDownLatch(1);
        when(vectors.search(anyList(), anyString(), anyInt()))
                .thenAnswer(
                        call -> {
                            try {
                                Thread.sleep(5000);
                            } catch (InterruptedException cancelled) {
                                interrupted.countDown();
                            }
                            return List.of();
                        })
                .thenReturn(List.of());
        var metrics = new SimpleMeterRegistry();
        try (var index = new PublicReferenceSearch(docs())) {
            var expected = index.search("cache", 3);
            index.enableHybrid(
                    ignored ->
                            new HybridKnowledgeSearch(
                                    vectors,
                                    metrics,
                                    new KnowledgeRetrievalSettings(),
                                    Duration.ofMillis(300)));
            assertThat(index.search("cache", 3)).isEqualTo(expected);
            assertThat(interrupted.await(2, TimeUnit.SECONDS)).isTrue();
            assertThat(
                            metrics.get("knowledge.retrieval.public.fallback")
                                    .tag("reason", "deadline")
                                    .counter()
                                    .count())
                    .isEqualTo(1);
            assertThat(index.search("cache", 3).mode()).isEqualTo("hybrid");
        } finally {
            metrics.close();
        }
    }

    @Test
    void cancelledButStillRunningIoKeepsItsSlotAndCannotBuildAQueue() throws Exception {
        var release = new CountDownLatch(1);
        var finished = new CountDownLatch(4);
        var started = new AtomicInteger();
        var vectors = mock(KnowledgeVectors.class);
        when(vectors.search(anyList(), anyString(), anyInt()))
                .thenAnswer(
                        call -> {
                            started.incrementAndGet();
                            try {
                                while (release.getCount() > 0) {
                                    try {
                                        release.await();
                                    } catch (InterruptedException ignored) {
                                        // 模拟没有立即响应线程中断的数据库驱动。
                                    }
                                }
                            } finally {
                                finished.countDown();
                            }
                            return List.of();
                        });
        var metrics = new SimpleMeterRegistry();
        try (var index = new PublicReferenceSearch(docs())) {
            var expected = index.search("cache", 3);
            index.enableHybrid(
                    ignored ->
                            new HybridKnowledgeSearch(
                                    vectors,
                                    metrics,
                                    new KnowledgeRetrievalSettings(),
                                    Duration.ofMillis(200)));
            try {
                for (int i = 0; i < 5; i++)
                    assertThat(index.search("cache", 3)).isEqualTo(expected);
                assertThat(started.get()).isEqualTo(4);
                assertThat(
                                metrics.get("knowledge.retrieval.public.fallback")
                                        .tag("reason", "busy")
                                        .counter()
                                        .count())
                        .isEqualTo(1);
            } finally {
                release.countDown();
            }
            assertThat(finished.await(2, TimeUnit.SECONDS)).isTrue();
        } finally {
            metrics.close();
        }
    }
}
