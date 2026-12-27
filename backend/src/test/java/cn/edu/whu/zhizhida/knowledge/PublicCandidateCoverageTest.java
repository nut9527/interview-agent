package cn.edu.whu.zhizhida.knowledge;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.anyInt;
import static org.mockito.ArgumentMatchers.anyList;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

import cn.edu.whu.zhizhida.ai.api.KnowledgeVectors;
import cn.edu.whu.zhizhida.interview.api.KnowledgeSnapshot;
import cn.edu.whu.zhizhida.knowledge.api.KnowledgeDocument.Chunk;
import cn.edu.whu.zhizhida.knowledge.api.KnowledgeDocument.Hit;
import io.micrometer.core.instrument.simple.SimpleMeterRegistry;
import java.util.List;
import org.junit.jupiter.api.Test;

class PublicCandidateCoverageTest {
    private static Hit block(String id, int n, String title, String text) {
        var chunk = new Chunk(id + ":" + n, n, "chapter " + n, 0, text.length(), 1, 1, text);
        return new Hit(id, title, "fixture", 1, chunk, 0);
    }

    @Test
    void onlyReclaimsALateDuplicateForAnUnrepresentedTechnicalSource() {
        var article = block("a", 1, "日志", "运行中写入事件。");
        var second = block("b", 1, "网络", "网络基础。");
        var redundant = block("a", 2, "日志", "其他说明。");
        var third = block("c", 1, "开发", "开发者文档。");
        var initial = List.of(article, second, redundant, third);
        var technical = block("d", 1, "NATS 入门", "NATS 支持请求应答。");
        var lexical =
                List.of(
                        block("e", 0, "NATS", "NATS 阅读摘要"),
                        block("f", 1, "NATS 目录", "一般说明"),
                        block("g", 1, "NATS", "MY_NATS_LOG 是自定义变量。"),
                        block("h", 1, "工具", "NATS 参数"),
                        technical);
        var selected = PublicCandidateCoverage.retain(initial, lexical, "NATS 使用方法");
        assertThat(selected).containsExactly(article, second, technical, third);
        assertThat(PublicCandidateCoverage.retain(selected, lexical, "NATS 使用方法"))
                .isEqualTo(selected);
        assertThat(PublicCandidateCoverage.retain(initial, lexical, "其他问题")).isEqualTo(initial);
    }

    @Test
    void onlyPublicHybridCanRecoverALexicalTopicAndOnlyFromActiveSnapshots() {
        var vectors = mock(KnowledgeVectors.class);
        var overview = block("a", 1, "手册", "NATS 请求应答示例。");
        var more = block("a", 2, "手册", "NATS 请求应答示例二。");
        var specialist = block("b", 1, "NATS", "NATS 服务订阅。");
        var unauthorized = block("x", 1, "NATS", "NATS 请求应答。");
        var docs =
                List.of(
                        new KnowledgeSnapshot("a", "手册", "public", 1, "ha", "", List.of()),
                        new KnowledgeSnapshot("b", "NATS", "public", 1, "hb", "", List.of()));
        var scope = new KnowledgeVectors.Scope("a", 1, "ha");
        when(vectors.search(anyList(), anyString(), anyInt()))
                .thenReturn(
                        List.of(
                                new KnowledgeVectors.Match(scope, overview.chunk().id()),
                                new KnowledgeVectors.Match(scope, more.chunk().id())));
        var metrics = new SimpleMeterRegistry();
        try {
            var search = new HybridKnowledgeSearch(vectors, metrics);
            var hits = List.of(overview, more, specialist, unauthorized);
            String query = "NATS 请求应答";
            assertThat(search.search(docs, hits, query, 2))
                    .extracting(Hit::documentId)
                    .containsExactly("a", "a");
            var found = search.searchPublic(docs, hits, query, 2);
            assertThat(found.fallback()).isFalse();
            assertThat(found.hits()).extracting(Hit::documentId).containsExactly("a", "b");
            assertThat(search.searchPublic(docs.subList(0, 1), hits, query, 2).hits())
                    .extracting(Hit::documentId)
                    .containsExactly("a", "a");
        } finally {
            metrics.close();
        }
    }
}
