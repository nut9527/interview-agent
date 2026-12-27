package cn.edu.whu.zhizhida.knowledge;

import static org.assertj.core.api.Assertions.assertThat;

import cn.edu.whu.zhizhida.knowledge.api.KnowledgeDocument.Chunk;
import cn.edu.whu.zhizhida.knowledge.api.KnowledgeDocument.Hit;
import java.util.ArrayList;
import java.util.List;
import org.junit.jupiter.api.Test;

class PublicPassagesTest {
    private static Hit block(String doc, int version, int ordinal, String body) {
        var chunk = new Chunk(doc + ":" + ordinal, ordinal, "同步协议", 0, body.length(), 1, 1, body);
        return new Hit(doc, "同步协议", "local", version, chunk, 0);
    }

    @Test
    void onlyNewBodyBlocksFromTheChosenSourceAndVersionCanSupplementIt() {
        var first = block("a", 1, 1, "同步协议支持增量备份。");
        var target = block("a", 1, 2, "增量备份发生冲突时，先检查版本号。");
        var lookup = new PublicPassages("增量备份发生冲突时检查什么？", List.of(first));
        var pool =
                List.of(
                        first,
                        block("b", 1, 2, target.chunk().content()),
                        block("a", 2, 3, target.chunk().content()),
                        block("a", 1, 0, target.chunk().content()),
                        block("a", 1, 4, "## 增量备份\n其他内容"),
                        target);
        assertThat(lookup.find(pool, first, first.chunk().content())).containsExactly(target);
        var many = new ArrayList<Hit>();
        for (int i = 2; i < 24; i++) many.add(block("a", 1, i, target.chunk().content()));
        assertThat(lookup.find(many, first, first.chunk().content())).hasSize(8);
    }

    @Test
    void secondaryLookupCantIntroduceAHiddenSourceOrSatisfyAFailedGate() {
        var docs = new ArrayList<GlobalLibraryStore.Doc>();
        for (int i = 0; i < 5; i++) {
            String title = "同步服务" + i;
            String body = "## 备份\n增量备份会先检查版本。\n\n## 冲突\n增量备份发生冲突时，应记录版本号。服务编号" + i + "。";
            docs.add(
                    new GlobalLibraryStore.Doc(
                            "file:" + i,
                            PublicReferenceSearch.sha256(body),
                            new GlobalLibraryStore.Meta(
                                    title, "topic", "local", null, null, List.of()),
                            body));
        }
        try (var index = new PublicReferenceSearch(docs)) {
            var ranked =
                    index.candidates().stream()
                            .filter(h -> h.chunk().content().contains("会先检查"))
                            .limit(4)
                            .toList();
            assertThat(ranked).hasSize(4);
            String query = "增量备份发生冲突时应记录什么？";
            var top =
                    index.select(ranked, query).stream()
                            .limit(3)
                            .map(PublicSourceRanking.Source::id)
                            .toList();
            assertThat(index.supplemental(ranked, query))
                    .extracting(Hit::documentId)
                    .containsExactlyElementsOf(top);
            var limited = "只看《同步服务0》，" + query;
            assertThat(index.select(ranked, limited))
                    .extracting(PublicSourceRanking.Source::summary)
                    .containsExactly("增量备份会先检查版本。");
            assertThat(index.supplemental(ranked, limited)).isEmpty();
            assertThat(index.supplemental(ranked, "本项目的增量备份昨晚延迟多少毫秒？")).isEmpty();
            assertThat(index.supplemental(List.of(), query)).isEmpty();
        }
    }
}
