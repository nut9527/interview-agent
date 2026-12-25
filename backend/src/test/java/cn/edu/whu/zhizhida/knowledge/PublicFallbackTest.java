package cn.edu.whu.zhizhida.knowledge;

import static org.assertj.core.api.Assertions.*;
import static org.mockito.Mockito.*;

import cn.edu.whu.zhizhida.ai.api.KnowledgeVectors;
import cn.edu.whu.zhizhida.common.BusinessException;
import cn.edu.whu.zhizhida.knowledge.domain.KnowledgeText;
import io.micrometer.core.instrument.simple.SimpleMeterRegistry;
import java.util.List;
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
}
