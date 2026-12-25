package cn.edu.whu.zhizhida.knowledge;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.*;

import cn.edu.whu.zhizhida.ai.api.KnowledgeVectors;
import cn.edu.whu.zhizhida.interview.api.KnowledgeSnapshot;
import cn.edu.whu.zhizhida.knowledge.api.KnowledgeDocument.Chunk;
import cn.edu.whu.zhizhida.knowledge.api.KnowledgeDocument.Hit;
import cn.edu.whu.zhizhida.knowledge.domain.KnowledgeText;
import io.micrometer.core.instrument.simple.SimpleMeterRegistry;
import java.util.*;
import org.junit.jupiter.api.Test;

class GlobalTokenBudgetTest {
    @Test
    void cachedFusionMatchesLiveRankingWithTiesRepeatedHeadingsAndSemanticOnlyHits() {
        var docs = new ArrayList<KnowledgeSnapshot>();
        var candidates = new ArrayList<Hit>();
        for (int d = 0; d < 4; d++) {
            String id = "global:" + d;
            docs.add(new KnowledgeSnapshot(id, "示例", id, 1, "hash" + d, "", List.of()));
            for (int n = 1; n <= 36; n++) {
                String text = (n % 5 == 0 ? "独立主题" : "缓存一致性") + n;
                var chunk =
                        new Chunk(
                                id + ":" + n,
                                n,
                                n % 4 == 0 ? "" : "章节 " + (n % 3),
                                0,
                                text.length(),
                                1,
                                1,
                                text);
                candidates.add(new Hit(id, "示例", id, 1, chunk, 0));
            }
        }
        var semantic = new ArrayList<>(candidates);
        Collections.shuffle(semantic, new Random(508));
        var query = "缓存一致性";
        var lexical = KnowledgeText.rank(candidates, query, 100);
        var scopes =
                docs.stream()
                        .map(d -> new KnowledgeVectors.Scope(d.id(), d.version(), d.sha256()))
                        .toList();
        var model = mock(KnowledgeVectors.class);
        var metrics = new SimpleMeterRegistry();
        try {
            for (int limit : List.of(30, 100)) {
                var vector = semantic.subList(0, limit);
                when(model.search(scopes, query, limit))
                        .thenReturn(
                                vector.stream()
                                        .map(
                                                h ->
                                                        new KnowledgeVectors.Match(
                                                                scopes.stream()
                                                                        .filter(
                                                                                s ->
                                                                                        s.documentId()
                                                                                                .equals(
                                                                                                        h
                                                                                                                .documentId()))
                                                                        .findFirst()
                                                                        .orElseThrow(),
                                                                h.chunk().id()))
                                        .toList());
                var live =
                        new HybridKnowledgeSearch(
                                model,
                                metrics,
                                new KnowledgeRetrievalSettings(60, limit, limit, 2));
                assertThat(GlobalTokenBudget.fuse(lexical.subList(0, limit), vector, limit))
                        .extracting(h -> h.chunk().id())
                        .containsExactlyElementsOf(
                                live.search(docs, candidates, query, limit).stream()
                                        .map(h -> h.chunk().id())
                                        .toList());
            }
        } finally {
            metrics.close();
        }
    }
}
