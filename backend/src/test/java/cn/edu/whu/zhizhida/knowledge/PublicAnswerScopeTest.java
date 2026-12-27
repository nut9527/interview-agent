package cn.edu.whu.zhizhida.knowledge;

import static org.assertj.core.api.Assertions.assertThat;

import java.util.List;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

class PublicAnswerScopeTest {
    @ParameterizedTest
    @ValueSource(strings = {"Luna,Orion", "预发布,生产环境", "昨晚,今天", "延迟,间隔", "毫秒,纳秒"})
    void changingOneFactCannotMakeAnUnrelatedRecordSupportTheSameQuestion(String change) {
        String query = "本项目 Luna 预发布昨晚请求延迟多少毫秒？";
        String fact = "本项目 Luna 预发布昨晚请求延迟为 22 毫秒。";
        var pair = change.split(",");
        var tutorial = local("操作方法", "查看 Luna 预发布的请求延迟时，先选择时间范围，再读取毫秒数。");
        var matching = local("实测记录", fact);
        var other = local("实测记录", fact.replace(pair[0], pair[1]));
        try (var guide = new PublicReferenceSearch(List.of(tutorial));
                var exact = new PublicReferenceSearch(List.of(tutorial, matching, other));
                var partial = new PublicReferenceSearch(List.of(tutorial, other))) {
            assertThat(guide.search(query, 3).references()).isEmpty();
            assertThat(partial.search(query, 3).references()).isEmpty();
            assertThat(exact.search(query, 3).references())
                    .extracting(PublicReferenceSearch.Reference::summary)
                    .containsExactly(fact);
            assertThat(guide.search("如何查看本项目 Luna 预发布昨晚的请求延迟？", 3).references())
                    .extracting(PublicReferenceSearch.Reference::title)
                    .containsExactly("操作方法");
        }
    }

    private static GlobalLibraryStore.Doc local(String title, String text) {
        String hash = PublicReferenceSearch.sha256(text);
        var meta = new GlobalLibraryStore.Meta(title, "topic", "local", null, null, List.of());
        return new GlobalLibraryStore.Doc("file:" + hash, hash, meta, text);
    }

    @Test
    void specificTimeAndEnvironmentNeedTheirOwnRecord() {
        var scope = new PublicAnswerScope("本项目 Luna 预发布昨晚请求延迟多少毫秒？");
        assertThat(scope.accepts("本项目 Luna 预发布", "昨晚请求延迟为 20 ms。")).isTrue();
        assertThat(scope.accepts("本项目 Luna 预发布", "昨天请求延迟为 20 ms。")).isFalse();
        assertThat(scope.accepts("本项目 Luna 生产环境", "昨晚请求延迟为 20 ms。")).isFalse();
        assertThat(scope.accepts("本项目 Luna 预发布", "昨晚暂无记录。今天请求延迟为 20 ms。")).isFalse();
        assertThat(
                        new PublicAnswerScope("如何查看本项目 Luna 昨晚的延迟？")
                                .accepts("操作指南", "在观测页面选择 Luna 服务及查询时段。"))
                .isTrue();
    }

    @Test
    void aGenericLimitIsNotAnOwnersConfiguration() {
        var scope = new PublicAnswerScope("星河配送的 Atlas 消息最多重试几次？");
        assertThat(scope.accepts("通用指南", "Atlas 消息最多重试 6 次。")).isFalse();
        assertThat(scope.accepts("星河配送", "Atlas 消息最多重试 6 次。")).isTrue();
    }

    @Test
    void aVersionOrChapterNumberCannotStandInForTheRequestedField() {
        var capacity = new PublicAnswerScope("《镜像规范》第3版中默认预取条数是多少？");
        assertThat(capacity.accepts("《镜像规范》第3版", "第 4 章说明消息队列。")).isFalse();
        assertThat(capacity.accepts("《镜像规范》第3版", "默认预取条数为 10。")).isTrue();
        var edition = new PublicAnswerScope("只按《镜像规范》v3.2 的说明，怎样重试？");
        assertThat(edition.accepts("《镜像规范》v3.1", "支持重试。")).isFalse();
        assertThat(edition.accepts("《镜像规范》v3.20", "支持重试。")).isFalse();
        assertThat(edition.accepts("《镜像规范》v3.2", "支持重试。")).isTrue();
    }

    @Test
    void aComparisonNeedsTheActualAttributeInAdditionToSharedKeywords() {
        var scope = new PublicAnswerScope("两款 Atlas 服务器中哪款的机箱容积最大？");
        assertThat(scope.accepts("Atlas 服务器", "两款服务器中第二款支持最大吞吐量。")).isFalse();
        assertThat(scope.accepts("Atlas 服务器", "两款产品中第一款机箱容积最大。")).isTrue();
    }

    @Test
    void measurementMustUseTheRequestedUnitAndMetricInTheSameSentence() {
        var scope = new PublicAnswerScope("本项目 Orion 接口延迟是多少毫秒？");
        assertThat(scope.accepts("本项目 Orion", "接口延迟为 48 ms。")).isTrue();
        assertThat(scope.accepts("本项目 Orion", "接口延迟为 48 纳秒。")).isFalse();
        assertThat(scope.accepts("本项目 Orion", "接口延迟尚未记录。重试间隔为 48 毫秒。")).isFalse();
        assertThat(scope.accepts("本项目 Orion", "例如接口延迟 48 ms。")).isFalse();
        assertThat(scope.accepts("本项目 Orion", "示例程序的延迟为 1 ms。实测接口延迟为 62 毫秒。")).isTrue();
    }

    @Test
    void genericSpecificationDoesNotNeedTheCallersNameButMeasuredDataDoes() {
        var generic = new PublicAnswerScope("Delta 写入失败，Gamma 的记录最多支持几个字节？");
        var observation = new PublicAnswerScope("本机 Delta 写入 Gamma 的记录实测有几个字节？");
        var sentence = "Gamma 的记录最多支持 8 个字节。";
        assertThat(generic.accepts("编码规范", sentence)).isTrue();
        assertThat(generic.accepts("编码规范", "其他格式最多支持 8 个字节。")).isFalse();
        assertThat(observation.accepts("本机", "Delta 未开启。" + sentence)).isFalse();
        assertThat(observation.accepts("本机 Delta", "Gamma 的记录实测为 8 个字节。")).isTrue();
    }

    @Test
    void measurementCannotBorrowAnotherSentencesDateOrSubject() {
        var scope = new PublicAnswerScope("青杉服务在 2026 年 5 月 2 日实测延迟多少毫秒？");
        assertThat(scope.accepts("日报", "青杉服务在 2026 年 5 月 2 日已发布。青杉服务延迟 15 毫秒。")).isFalse();
        assertThat(scope.accepts("日报", "青杉服务已发布。蓝杉服务在 2026 年 5 月 2 日延迟 15 毫秒。")).isFalse();
        assertThat(scope.accepts("青杉服务", "2026 年 5 月 2 日延迟 15 毫秒。")).isTrue();
    }

    @Test
    void doesNotConfuseAReadingExampleOrAMethodWithAnObservation() {
        var example = "Orion 的示例配置中重试间隔为 12 秒。";
        assertThat(new PublicAnswerScope("Orion 重试间隔的示例是多少秒？").accepts("参数指南", example)).isTrue();
        assertThat(new PublicAnswerScope("本项目 Orion 的重试间隔是多少秒？").accepts("本项目", example)).isFalse();
        assertThat(
                        new PublicAnswerScope("如何在本机测量 Orion 接口的延迟？")
                                .accepts("参数指南", "向 Orion 请求接口并记录发送到响应的间隔。"))
                .isTrue();
    }

    @Test
    void aVersionOrSimilarParameterDoesNotProvideTheRequestedMeasurement() {
        var scope = new PublicAnswerScope("本机 Aurora 设置的 cache_size 是多少字节？");
        assertThat(scope.accepts("本机 Aurora", "cache_size 生效于 2024-08-14。")).isFalse();
        assertThat(scope.accepts("本机 Aurora", "cache_size_backup=4096 字节")).isFalse();
        assertThat(scope.accepts("本机 Aurora", "cache_size=4096 字节")).isTrue();
    }
}
