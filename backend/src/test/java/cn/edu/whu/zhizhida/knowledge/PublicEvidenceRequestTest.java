package cn.edu.whu.zhizhida.knowledge;

import static org.assertj.core.api.Assertions.assertThat;

import java.util.List;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;

class PublicEvidenceRequestTest {
    @ParameterizedTest
    @CsvSource(
            delimiter = '|',
            textBlock =
                    """
        今天的退款任务调用日志服务后，操作记录写进独立事务了吗？没贴配置。|今天退款任务已用独立事务写入操作记录。|退款任务|结算任务
        我今天早上跑的注册审批流卡在第三步，Agent 调用返回的是超时还是权限不足？|今天早上注册审批流的 Agent 调用返回权限不足。|早上|下午
        9 月 8 日凌晨那波库存查询，响应等了多少毫秒？|9 月 8 日凌晨库存查询实测 52 毫秒。|8 日|9 日
        海桥书屋的 Redis 从库已经切成 allkeys 了，主库这边现在也是一样吗？|海桥书屋 Redis 主库已使用 allkeys。|主库|从库
        松柏园区的报销制度库，RAG 检索按部门隔离还是按单位隔离？|松柏园区报销制度库的 RAG 检索按单位隔离。|松柏园区|桂花园区
        青叶网上一次扩容后的第一小时，队列等待时间的 P90 降了百分之几？|青叶网扩容后的第一小时队列等待时间 P90 降了 12%。|第一小时|第二小时
        算一下青叶网九月最后一周启用改写的请求占了百分之几？|青叶网九月最后一周启用改写的请求占了 18%。|18%|18 条
        帮我确认那次语音通话卡顿时的 TCP 重传，是 RTO 到期还是重复确认？|语音通话卡顿时的 TCP 重传由重复确认触发。|语音通话|视频面试
        同看青叶网九月最后一周的检索记录，改写步骤额外输入的 Token 总数是多少？|青叶网九月最后一周检索记录中的改写输入 Token 总数为 120。|九月|十月
        周二我在办公室那次抓包，重传距离原报文发出相差几微秒？|周二办公室抓包显示重传相差 15 微秒。|微秒|纳秒
        我刚在资料库里搜调休，没搜到是因为 RAG 没有召回，还是权限过滤？|调休条目因权限过滤未显示。|调休|年假
        周五那场抢票压测，请求等了多少毫秒？|周五抢票压测中请求等了 27 ms。|抢票|退票
        青山商店把退货审批接上了 Workflow，现在每单允许 Agent 介入几回？|青山商店的退货审批 Workflow 允许 Agent 每单介入 2 次。|青山商店|海风商场
        我这次查绝版书籍，空值缓存是数据库确认不存在，还是 Redis 读超时触发的？|绝版书籍空值缓存由 Redis 读超时触发。|绝版书籍|预约图书
        """)
    void empiricalQuestionsNeedTheRightRecord(
            String query, String fact, String key, String change) {
        var guide = local("开发教程", "例如，" + fact);
        var unrelated = local("另一条记录", fact.replace(key, change));
        var record = local("当班记录", fact);
        try (var tutorial = new PublicReferenceSearch(List.of(guide));
                var search = new PublicReferenceSearch(List.of(guide, unrelated));
                var withRecord = new PublicReferenceSearch(List.of(guide, unrelated, record))) {
            assertThat(tutorial.search(query, 3).references()).isEmpty();
            assertThat(search.search(query, 3).references()).isEmpty();
            assertThat(withRecord.search(query, 3).references())
                    .extracting(PublicReferenceSearch.Reference::summary)
                    .containsExactly(fact);
        }
    }

    @ParameterizedTest
    @CsvSource(
            delimiter = '|',
            textBlock =
                    """
        分组策略里哪个班级先从队列移出？|分组策略由一年级一班这个班级先从队列移出。|分组策略按请求时间先后依次从队列移出。
        哪几个索引前缀对应滨海配送区？|索引前缀 590 对应滨海配送区。|索引前缀 590 对应内陆配送区。
        两张快照中哪一张的林地面积更大？|第二张快照的林地面积更大。|第一张快照的磁盘占用更大。
        今天轮到哪栋楼了？|今天轮到三号楼了。|今天公布明天的楼栋安排。
        这个例子里用了哪个连接编号？|连接编号为 C-908。|连接编号未记录，另有线程编号 72。
        《对象存储》第2版中 Atlas 表的磁盘占用量具体多大？|Atlas 表的磁盘占用量为 8 MiB。|Atlas 表的磁盘占用量未列出，见第 8 页。
        """)
    void aSharedTermOrNumberIsNotTheAnswer(String query, String fact, String other) {
        var scope = new PublicAnswerScope(query);
        String title = "《对象存储》第2版";
        assertThat(scope.accepts(title, fact)).isTrue();
        assertThat(scope.accepts(title, other)).isFalse();
    }

    @Test
    void supportMustReferToTheRequestedAttribute() {
        var scope = new PublicAnswerScope("《索引参考》第3版中 Luna 表的磁盘占用量是多大？");
        assertThat(scope.accepts("《索引参考》第3版", "Orion 表的磁盘占用量为 4 MiB。")).isFalse();
        assertThat(scope.accepts("《索引参考》第3版", "Luna 表的磁盘占用量见附录。样例图像为 4 MiB。")).isFalse();
        assertThat(scope.accepts("《索引参考》第3版", "Luna 表的磁盘占用量为 4 MiB。")).isTrue();
    }

    @Test
    void aGuideCanExplainHowToDiagnoseAnIncident() {
        var scope = new PublicAnswerScope("如何确认昨天的任务是超时还是权限不足？");
        assertThat(scope.accepts("操作指南", "对照任务结束状态和调用错误码。")).isTrue();
    }

    @Test
    void aRecordCanOverrideTheDefaultPeriodInTheHeading() {
        var scope = new PublicAnswerScope("白鹭书店周一的订单查询，响应等了多少毫秒？");
        assertThat(scope.accepts("白鹭书店周一日报", "订单查询响应等了 50 毫秒。")).isTrue();
        assertThat(scope.accepts("白鹭书店周一日报", "周二订单查询响应等了 50 毫秒。")).isFalse();
    }

    @Test
    void aGenericDiscussionOfTheCurrentRowDoesNotAskForARecord() {
        var scope = new PublicAnswerScope("快照读中这条记录的当前版本不可见时，靠哪一列找到旧值？");
        assertThat(scope.restricted()).isFalse();
    }

    private static GlobalLibraryStore.Doc local(String title, String text) {
        String hash = PublicReferenceSearch.sha256(text);
        var meta = new GlobalLibraryStore.Meta(title, "topic", "local", null, null, List.of());
        return new GlobalLibraryStore.Doc("file:" + hash, hash, meta, text);
    }
}
