package cn.edu.whu.zhizhida.knowledge;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.anyInt;
import static org.mockito.ArgumentMatchers.anyList;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

import cn.edu.whu.zhizhida.ai.api.KnowledgeVectors;
import cn.edu.whu.zhizhida.knowledge.GlobalLibraryStore.Doc;
import cn.edu.whu.zhizhida.knowledge.GlobalLibraryStore.Meta;
import java.util.ArrayList;
import java.util.List;
import java.util.stream.Stream;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.Arguments;
import org.junit.jupiter.params.provider.MethodSource;

/** 独立合成对照。只检查公共来源的适用范围，不要求阅读工具生成答案或给出固定排名。 */
class PublicAnswerabilityTest {
    private record Probe(String name, String query, List<Doc> distractors, Doc relevant) {}

    private static Doc local(String title, String body) {
        String hash = PublicReferenceSearch.sha256(body);
        var meta = new Meta(title, "fixture", "local", null, null, List.of());
        return new Doc("file:" + hash, hash, meta, body);
    }

    private static Doc catalog(String title, String summary) {
        String hash = PublicReferenceSearch.sha256(summary);
        var meta =
                new Meta(
                        title,
                        "fixture",
                        "catalog",
                        "https://example.org/" + hash,
                        summary,
                        List.of());
        return new Doc("catalog:" + hash, hash, meta, summary);
    }

    private static Stream<Arguments> probes() {
        var example = catalog("Orion SDK 参数说明", "Orion 示例配置的重试间隔为 2 秒，实际部署时可以修改。");
        var guide = local("构建性能排查", "在本机测量增量编译耗时，先预热构建，再逐次记录每次编译的起止时间，取差值的平均数。");
        var probes =
                List.of(
                        new Probe(
                                "示例和项目归属不能跨文档拼成实配值",
                                "本项目部署的 Orion 实例实际设置的重试间隔是多少秒？",
                                List.of(example, local("部署分工", "本项目的 Orion 实例由平台组部署，维护联系人见通讯录。")),
                                local("部署核对记录", "本项目部署的 Orion 实例实际设置的重试间隔为 13 秒。")),
                        new Probe(
                                "另一版手册有数字",
                                "《岚桥运维手册》第4版规定的告警静默周期是多少分钟？",
                                List.of(local("历史版", "《岚桥运维手册》第3版规定的告警静默周期为 10 分钟。")),
                                local("新修订", "《岚桥运维手册》第4版规定的告警静默周期是 25 分钟。")),
                        new Probe(
                                "同一任务的另一日实绩",
                                "青杉归档服务在 2026 年 7 月 8 日实际导入了多少批文件？",
                                List.of(local("前一日日报", "青杉归档服务在 2026 年 7 月 7 日实际导入了 22 批文件。")),
                                local("归档日报", "青杉归档服务在 2026 年 7 月 8 日实际导入了 16 批文件。")),
                        new Probe(
                                "同词异义，物理端口与监听端口",
                                "网管交换机的 PoE 端口能提供多少瓦供电功率？",
                                List.of(catalog("软件部署", "调试服务的监听端口由启动参数指定，端口号示例为 9132。")),
                                local("网管交换机规格", "这款网管交换机的 PoE 端口能提供 30 瓦供电功率。")),
                        new Probe(
                                "英文标识符内的子串",
                                "ＳＳＥ",
                                List.of(local("入库字段", "ASSET_ID 表示资产编号，随资产登记时生成。")),
                                local("推送协议", "SSE 用于服务端向浏览器持续推送事件。")),
                        new Probe(
                                "只出现一个已知别名",
                                "singleflight",
                                List.of(local("邮件通知", "离线收件人下次登录时可查看历史邮件。")),
                                local("热点加载", "请求合并能让并发读取共享一次加载结果。")),
                        new Probe("测量方法不等于本机测量值", "我这台机器一次增量编译平均耗时多少毫秒？", List.of(guide), null),
                        new Probe("同一资料可以回答本机操作方法", "如何在本机测量增量编译的平均耗时？", List.of(), guide),
                        new Probe("示例参数仍可作为通用延伸阅读", "Orion 重试间隔的示例配置是多少秒？", List.of(), example));
        var rows = Stream.<Arguments>builder();
        for (String mode : List.of("bm25f", "hybrid")) {
            for (var p : probes) {
                if (!p.distractors().isEmpty())
                    rows.add(
                            Arguments.of(
                                    mode, p.name() + " / 无依据", p.query(), p.distractors(), null));
                if (p.relevant() != null) {
                    var library = new ArrayList<>(p.distractors());
                    library.add(p.relevant());
                    rows.add(
                            Arguments.of(
                                    mode, p.name() + " / 有依据", p.query(), library, p.relevant()));
                }
            }
        }
        return rows.build();
    }

    @ParameterizedTest(name = "{0} · {1}")
    @MethodSource("probes")
    void distinguishesSupportedReadingFromCoincidentalMatches(
            String mode, String name, String query, List<Doc> library, Doc relevant) {
        try (var index = new PublicReferenceSearch(library)) {
            if (mode.equals("hybrid")) includeAllNeighbors(index);
            var result = index.search(query, 3);
            assertThat(result.mode()).isEqualTo(mode);
            if (mode.equals("hybrid"))
                assertThat((long) index.health().get("vectorCandidates")).isPositive();
            if (relevant == null) {
                assertThat(result.references()).as(name).isEmpty();
            } else {
                String url = relevant.meta().url();
                assertThat(result.references())
                        .as(name)
                        .extracting(PublicReferenceSearch.Reference::url)
                        .contains(
                                url == null
                                        ? "/knowledge?reference=global-" + relevant.hash()
                                        : url);
            }
        }
    }

    // 只替换向量近邻查询。按资料原顺序送回全部真实片段，干扰项排前，不向检索器透露预标。
    private static void includeAllNeighbors(PublicReferenceSearch index) {
        var vectors = mock(KnowledgeVectors.class);
        var neighbors =
                index.snapshots().stream()
                        .flatMap(
                                doc -> {
                                    var scope =
                                            new KnowledgeVectors.Scope(
                                                    doc.id(), doc.version(), doc.sha256());
                                    return index.candidates().stream()
                                            .filter(hit -> hit.documentId().equals(doc.id()))
                                            .map(
                                                    hit ->
                                                            new KnowledgeVectors.Match(
                                                                    scope, hit.chunk().id()));
                                })
                        .toList();
        when(vectors.search(anyList(), anyString(), anyInt())).thenReturn(neighbors);
        index.enableHybrid(metrics -> new HybridKnowledgeSearch(vectors, metrics));
    }
}
