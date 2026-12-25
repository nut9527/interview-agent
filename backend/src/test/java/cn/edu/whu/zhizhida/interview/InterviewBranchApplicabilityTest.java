package cn.edu.whu.zhizhida.interview;

import static org.assertj.core.api.Assertions.assertThat;

import cn.edu.whu.zhizhida.interview.InterviewBranchMatcher.Match;
import java.util.List;
import java.util.stream.IntStream;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.ValueSource;

/** 回答支持哪一节由业务条件决定，交换标题顺序不能改变结论。 */
class InterviewBranchApplicabilityTest {

    @ParameterizedTest
    @CsvSource(
            delimiter = '|',
            textBlock =
                    """
                    浏览器文件上传 | 手机扫码下载 | 网页文件选好了 | 怎么传附件 | 网页
                    在线订单翻页 | 离线导出明细 | 线上订单我翻了三页 | 怎么查旧订单 | 线上
                    在线订单翻页 | 离线导出明细 | 线上订单我翻了两页 | 怎么查旧订单 | 线上
                    普通通知 | 紧急公告 | 普通消息我点开了 | 通知怎么处理 | 普通消息
                    普通预约 | 临时派车 | 普通用车，能订到下午 | 订车时间怎么定 | 普通用车
                    普通预约 | 临时派车 | 普通用车我预订了 | 用车时刻怎么查 | 普通用车
                    用户代为签到 | 学生自主签到 | 用户帮家属签到 | 谁能代理 | 用户帮家属签到
                    运营月度报表 | 审计明细导出 | 我们开会时，运营先核对，报表随后生成 | 怎么汇总 | 报表
                    凭证上传规则 | 批量凭证上传规则 | 凭证要单独上传 | 格式限制 | 单独上传
                    未付款撤单 | 已付款退款 | 还没付款时我也退钱 | 撤单条件 | 还没付款
                    签收前退款 | 签收后换货 | 签收前退款 | 怎么办 | 签收前退款
                    签收前撤销 | 签收后撤销 | 签收之前就处理了 | 用哪个接口 | 签收之前
                    签收后撤销 | 签收前撤销 | 签收之后我仍允许撤销 | 用哪个接口 | 签收之后
                    目录写入 | 公开预览 | 导入新的目录时检查文件名 | 目录导入怎么去重 | 目录
                    目录写入 | 审核规则 | 导入目录要先去重 | 目录导入怎么做 | 目录
                    目录写入 | 审核单 | 导入目录要先去重 | 目录导入怎么做 | 目录
                    """)
    void qualifiedAliasRetainsTheObservedCue(
            String first, String second, String answer, String question, String cue) {
        var titles = List.of(first, second);
        assertThat(InterviewBranchAliases.match(titles, answer, question))
                .isEqualTo(new Match(0, cue));
        assertThat(InterviewBranchAliases.match(titles.reversed(), answer, question))
                .isEqualTo(new Match(1, cue));
    }

    @ParameterizedTest
    @CsvSource(
            delimiter = '|',
            textBlock =
                    """
                    浏览器文件上传 | 手机扫码下载 | 网页播放视频 | 怎么上传
                    浏览器文件上传 | 手机扫码下载 | 桌面端选择文件 | 如何选择
                    浏览器文件上传 | 浏览器文件预览 | 网页文件选好了 | 如何选择
                    浏览器端 | 移动客户端 | 网页端显示成功 | 如何选择
                    在线订单翻页 | 离线导出明细 | 线上订单我查了三条 | 怎么查询
                    在线订单翻页 | 离线导出明细 | 线上商品我翻了三页 | 怎么查询
                    在线订单翻页 | 离线导出明细 | 线上商品我翻了两页 | 怎么查询
                    在线订单翻页 | 离线导出明细 | 线下订单我翻了三页 | 怎么查询
                    在线订单翻页 | 在线订单下载 | 线上订单我翻了三页 | 怎么查询
                    在线翻页 | 离线导出明细 | 线上我翻了三页 | 怎么查询
                    普通通知 | 紧急公告 | 普通消息我点开了 | 怎么处理
                    普通通知 | 普通公告 | 普通消息我点开了 | 通知怎么处理
                    普通通知 | 紧急公告 | 普通消息我点开了 | 通知是否由你负责，还是别人
                    普通通知 | 紧急公告 | 普通消息我只听说过 | 通知怎么处理
                    普通预约 | 临时派车 | 普通用车 | 订车时间怎么定
                    普通预约 | 临时派车 | 普通用车我预订了 | 时间怎么定
                    普通预约 | 临时派车 | 普通用车我预订了 | 车辆额度多少
                    普通预约 | 普通派车 | 普通用车我预订了 | 车辆时间怎么定
                    用户代为签到 | 学生自主签到 | 用户帮忙处理 | 谁能代理
                    用户代为签到 | 学生自主签到 | 用户帮签到 | 谁能代理
                    用户代为签到 | 用户自助签到 | 用户帮家属签到 | 谁能代理
                    用户代为签到 | 学生自主签到 | 家属找用户帮忙签到 | 谁能代理
                    系统代为发 | 营销发送 | 系统帮商家发 | 谁能代理
                    系统写入 | 公开预览 | 我导入系统 | 系统导入怎么做
                    目录写入 | 公开预览 | 我不导入目录 | 目录导入怎么做
                    目录写入 | 公开预览 | 我没导入目录 | 目录导入怎么做
                    目录写入 | 公开预览 | 我只看过目录 | 目录导入怎么做
                    目录写入 | 公开预览说明 | 导入目录时先判重 | 目录导入和公开预览有什么关系
                    目录写入 | 公开预览说明 | 导入目录前会公开预览 | 目录导入怎么判重
                    目录写入 | 公开预览 | 公开预览时先导入目录 | 目录导入怎么判重
                    运营月度报表 | 审计明细导出 | 我们开会时，运营先核对，过完节，报表再生成 | 怎么汇总
                    运营月度报表 | 审计明细导出 | 我们开会时，运营需要在月底前把所有已经归档的历史数据重新核对一遍，报表再生成 | 怎么汇总
                    运营月度报表 | 审计年度报表 | 我们开会时，运营先核对，报表随后生成 | 怎么汇总
                    运营月度管理 | 审计年度报表 | 我们开会时，运营先核对，管理随后跟进 | 怎么汇总
                    凭证上传 | 批量凭证上传 | 单个凭证坏了 | 格式限制
                    凭证上传 | 批量凭证上传 | 单独上传照片 | 格式限制
                    凭证上传 | 批量凭证上传 | 单独上传凭证 | 批量会怎样
                    凭证上传 | 批量凭证上传 | 不走批量凭证上传 | 格式限制
                    凭证上传 | 批量凭证上传 | 批量凭证和单独上传都需要 | 格式限制
                    凭证上传 | 批量凭证上传 | 单条凭证上传我没记录 | 格式限制
                    凭证上传 | 批量凭证上传 | 单条凭证上传我听说过 | 格式限制
                    存订单 | 批量存订单 | 单独存订单 | 如何入库
                    未付款撤单 | 已付款退款 | 我只测了提交，尚未付款 | 怎么撤销
                    待付款撤单 | 已付款退款 | 待付款我没确认 | 怎么撤销
                    待付款撤单 | 已付款退款 | 待付款我只听说过 | 怎么撤销
                    目录写入 | 公开预览 | 我调整了公开预览的图标 | 谁做的
                    目录写入 | 公开预览 | 公开预览交给设计团队 | 谁做的
                    定期归档 | 手工导出 | ，我做手工导出 | 怎么做
                    待审批删除 | 已付款退款 | 我先核对单据 | 怎么做
                    未发货撤销 | 订单查询 | 我先核对单据 | 怎么做
                    普通预约 | 临时派车 | 普通用车，主管审批，能订到下午 | 订车时间怎么定
                    未提交审核 | 已提交审核 | 审核时是否已提交我没确认 | 怎么做
                    产品上架 | 批量产品上架 | 批量操作 | 怎么做
                    产品上架 | 批量产品上架 | 我不走批量产品上架 | 怎么做
                    """)
    void missingConditionsOrConflictingOwnershipLeaveTheScopeOpen(
            String first, String second, String answer, String question) {
        var titles = List.of(first, second);
        assertThat(InterviewBranchAliases.match(titles, answer, question)).isNull();
        assertThat(InterviewBranchAliases.match(titles.reversed(), answer, question)).isNull();
    }

    @ParameterizedTest
    @CsvSource(
            delimiter = '|',
            textBlock =
                    """
                    定期归档 | 手工导出 | 我做归档那次测了两遍 | 怎么做 | 归档
                    定期归档 | 手工导出 | 操作在归档里完成 | 怎么做 | 归档
                    定期归档 | 手工导出 | 操作在归档中完成 | 怎么做 | 归档
                    定期归档 | 手工导出 | 脚本归档了昨天的数据 | 怎么做 | 归档
                    手工导出 | 定期归档 | 服务器比对截止时间 | 手工执行导出时怎样比对截止时间 | 手工
                    手工导出 | 手工校验 | 服务器比对截止时间 | 手工执行导出时怎样比对截止时间 | 导出
                    账单归档 | 手工导出 | 这张单归档后才能查询 | 怎么做 | 归档
                    个人账户设置页 | 公开展览 | 账户关联了手机号 | 怎么做 | 账户
                    个人账户设置页 | 企业账户页 | 个人账户设置页加载慢 | 怎么做 | 个人账户设置页
                    定期归档 | 手工导出 | 定期任务通过排单系统自动触发归档 | 怎么做 | 定期
                    手工导出 | 手工校验 | 昨天我手工执行了数据导出 | 怎么做 | 手工执行了数据导出
                    个人账户设置页 | 公开展览 | 我了解个人账户页 | 怎么做 | 账户页
                    财务导出 | 库存管理 | 我做的是财务导出 | 怎么做 | 财务导出
                    库存管理 | 财务导出 | 业务在库存中处理 | 怎么做 | 库存
                    """)
    void subjectAndSharedContextDisambiguateSimilarHeadings(
            String first, String second, String answer, String question, String cue) {
        var titles = List.of(first, second);
        assertThat(InterviewBranchMatcher.match(titles, answer, question))
                .isEqualTo(new Match(0, cue));
        assertThat(InterviewBranchMatcher.match(titles.reversed(), answer, question))
                .isEqualTo(new Match(1, cue));
    }

    @ParameterizedTest
    @CsvSource(
            delimiter = '|',
            textBlock =
                    """
                    定期归档 | 手工导出 | 脚本没归档昨日记录 | 怎么做
                    定期归档 | 手工导出 | 我没看过归档 | 怎么做
                    定期归档 | 手工导出 | 未读过定期归档 | 怎么做
                    定期归档 | 手工导出 | 未读过这部分 | 定期归档这部分如何处理
                    定期归档 | 手工导出 | 服务器判断截止时间 | 你不知道定期归档的截止时间吗
                    定期归档 | 手工导出 | 服务器判断截止时间 | 非定期归档如何判断截止时间
                    定期归档 | 手工导出 | 超时就报错 | 定期归档超时，超时怎么办
                    个人账户设置页 | 企业账户设置页 | 账户关联了手机号 | 怎么做
                    个人用户设置页 | 公开展览 | 用户想重试 | 怎么做
                    个人账户设置页 | 公开展览 | 我之前只负责把数据同步到索引服务然后才看到这个账户页 | 怎么做
                    订单确认 | 手工导出 | 前台订单已确认 | 怎么做
                    提单审批 | 退款审批 | 前台提单已审批 | 怎么做
                    定期归档 | 手工导出 | 我做的是自己那个项目的定期批次归档 | 怎么做
                    定期归档 | 手工导出 | 未归档的记录怎么处理 | 怎么做
                    定期归档 | 手工导出 | 我在核对今天的资源占用情况时遇到了归档错误 | 怎么做
                    手工导出 | 手工校验 | 我没有看过导出的结果 | 怎么做
                    订单归档 | 合同归档 | 我在归档里查过 | 怎么做
                    个人账户设置页 | 公开展览 | 昨天在客户现场测试了整个管理后台的所有模块和登录接口以后才进入个人账户页 | 怎么做
                    定期归档 | 手工导出 | 冲突发生在归档前 | 怎么做
                    定期归档 | 手工导出 | 非定期任务的归档 | 怎么做
                    定期归档 | 手工导出 | 我没看过定期做的归档 | 怎么做
                    折扣管理 | 团购管理 | 用户折扣审核管理 | 怎么做
                    """)
    void negationGenericWordsAndDistantMentionsCannotSupplyTheSubject(
            String first, String second, String answer, String question) {
        var titles = List.of(first, second);
        assertThat(InterviewBranchMatcher.match(titles, answer, question)).isNull();
        assertThat(InterviewBranchMatcher.match(titles.reversed(), answer, question)).isNull();
    }

    @Test
    void aThirdUnrelatedHeadingDoesNotOverrideTheQualifiedChannel() {
        var titles = List.of("离线打印", "在线订单翻页", "商品导出");
        assertThat(InterviewBranchAliases.match(titles, "线上订单我翻了三页", "怎么查历史订单"))
                .isEqualTo(new Match(1, "线上"));
        assertThat(
                        InterviewBranchAliases.match(
                                List.of("订单归档", "手工导出", "手工归档"), "我只比对了截止时间", "手工执行归档时如何比对截止时间"))
                .isNull();
    }

    @Test
    void malformedSectionListsCannotRestrictTheCandidatePool() {
        var tooMany = IntStream.range(0, 65).mapToObj(i -> "报销申请" + i).toList();
        for (var titles :
                List.of(
                        List.of("报销申请"),
                        tooMany,
                        List.of("报销申请", "报销申请"),
                        List.of("报销申请", "备注"),
                        List.of("报销申请", "历史凭证".repeat(7)))) {
            var answer = titles.getFirst() + "需要审批";
            assertThat(InterviewBranchMatcher.match(titles, answer, "")).as("%s", titles).isNull();
            assertThat(InterviewBranchAliases.match(titles, answer, "")).as("%s", titles).isNull();
        }
    }

    @ParameterizedTest
    @ValueSource(strings = {"", "  ", "？", "，。"})
    void emptyAnswersCannotInheritTheQuestionTopic(String answer) {
        var titles = List.of("手工导出", "定期归档");
        assertThat(InterviewBranchMatcher.match(titles, answer, "如何手工导出")).isNull();
        assertThat(InterviewBranchAliases.match(titles, answer, "如何手工导出")).isNull();
    }
}
