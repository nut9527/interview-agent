package cn.edu.whu.zhizhida.knowledge;

import static org.assertj.core.api.Assertions.assertThat;

import cn.edu.whu.zhizhida.knowledge.GlobalLibraryStore.Doc;
import cn.edu.whu.zhizhida.knowledge.GlobalLibraryStore.Meta;
import java.io.IOException;
import java.util.List;
import org.junit.jupiter.api.Test;

class PublicSourceRankingTest {
    @Test
    void catalogKeywordsAreStillSearchableWithoutLeakingTagsIntoTheNote() throws IOException {
        var library = new ReferenceLibrary();
        try (var index = new PublicReferenceSearch(library, null)) {
            for (String term : List.of("ThreadPoolExecutor", "p99")) {
                var entry =
                        library.entries().stream()
                                .filter(e -> e.terms().stream().anyMatch(term::equalsIgnoreCase))
                                .findFirst()
                                .orElseThrow();
                var result = index.search(term, 3);
                assertThat(result.references())
                        .contains(
                                new PublicReferenceSearch.Reference(
                                        entry.referenceTitle(), entry.url(), entry.summary()));
            }
        }
    }

    @Test
    void exactCompoundAndComplementarySourceSurviveRepeatedOverviewHits() {
        var guide = local("消息系统总览", "事件网关的接收与处理分别对应两个接口。");
        var other = local("消息处理", "事件网关的超时处理涉及接收策略。");
        var overview = local("通信概览", "超时策略影响消息处理，事件网关负责接收。");
        var read = local("read_timeout 参数说明", "read_timeout 限制事件网关等待接收的时间，超时后取消。");
        var write = local("write_timeout 参数说明", "write_timeout 限制事件网关推送消息的时间，超时后取消。");
        try (var index = new PublicReferenceSearch(List.of(guide, other, overview, read, write))) {
            var ranked = index.candidates();
            var query = "事件网关 read_timeout 和 write_timeout 分别如何处理超时？";
            var expected = index.select(ranked, query);
            assertThat(expected.stream().limit(3).map(PublicSourceRanking.Source::id))
                    .contains(read.id(), write.id());
            var withRepeat = new java.util.ArrayList<>(ranked);
            withRepeat.addFirst(ranked.getFirst());
            assertThat(index.select(withRepeat, query)).isEqualTo(expected);
            assertThat(index.select(ranked.subList(0, 3), query))
                    .extracting(PublicSourceRanking.Source::id)
                    .doesNotContain(read.id(), write.id());
        }
    }

    @Test
    void compoundWithItsRequestedAttributeOutranksAnOverview() {
        var overview = local("缓存总览", "新接口采用 Edge-Cache 提供缓存，支持快速读写。");
        var details = local("缓存参数", "Edge-Cache 失效后，缓存会从上游异步刷新。");
        try (var index = new PublicReferenceSearch(List.of(overview, details))) {
            var ranked = index.select(index.candidates(), "Edge-Cache 失效后如何刷新缓存？");
            assertThat(ranked)
                    .extracting(PublicSourceRanking.Source::id)
                    .containsExactly(details.id(), overview.id());
        }
    }

    @Test
    void aliasSpellingsAreNotIndependentEvidenceForAnotherTopic() {
        var article = local("缓存规范", "TTL 也叫过期时间或生存时间。");
        try (var index = new PublicReferenceSearch(List.of(article))) {
            assertThat(index.search("TTL", 1).references()).hasSize(1);
            assertThat(index.search("TTL 证书轮换", 3).references()).isEmpty();
        }
    }

    @Test
    void calendarNumbersAndEditionsAreNotMeasurements() {
        var date = local("发布记录", "青松服务在 2026 年 5 月 4 日实际发布了新版本。");
        var edition = local("版本说明", "《青松手册》第2版给出了连接池参数的含义。");
        try (var index = new PublicReferenceSearch(List.of(date, edition))) {
            assertThat(index.search("青松服务在 2026 年 5 月 4 日实际发布了多少次？", 3).references()).isEmpty();
            assertThat(index.search("《青松手册》第2版中的连接池上限是多少？", 3).references()).isEmpty();
        }
    }

    @Test
    void sourceAndIdentifierMustBothMatchTheMeasurement() {
        var unrelated = local("监控记录", "本项目 Beta 的 max_wait 实际设置为 14 秒。");
        var partial = local("项目交接", "本项目 Alpha 的实际规划稍后更新。");
        var near = local("旧参数", "本项目 Alpha 的 max_wait_backup 实际设置为 5 秒。");
        try (var index = new PublicReferenceSearch(List.of(unrelated, partial, near))) {
            assertThat(index.search("本项目 Alpha 的 max_wait 实际设置为多少秒？", 3).references()).isEmpty();
        }
    }

    private static Doc local(String title, String body) {
        var hash = PublicReferenceSearch.sha256(body);
        return new Doc(
                "file:" + hash,
                hash,
                new Meta(title, "fixture", "local", null, null, List.of()),
                body);
    }
}
