package cn.edu.whu.zhizhida.learning;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyBoolean;
import static org.mockito.ArgumentMatchers.anyList;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.doAnswer;

import cn.edu.whu.zhizhida.IntegrationTestBase;
import cn.edu.whu.zhizhida.P0Study;
import cn.edu.whu.zhizhida.ai.api.AiMode;
import cn.edu.whu.zhizhida.evaluation.api.AssessmentDraft;
import cn.edu.whu.zhizhida.evaluation.api.AssessmentEvaluator;
import cn.edu.whu.zhizhida.evaluation.api.AssessmentResult;
import cn.edu.whu.zhizhida.evaluation.api.DetailedAssessment;
import cn.edu.whu.zhizhida.evaluation.api.DetailedAssessmentDraft;
import cn.edu.whu.zhizhida.interview.InterviewRunModel;
import cn.edu.whu.zhizhida.interview.InterviewSessionRepository;
import cn.edu.whu.zhizhida.interview.api.InterviewAgentState;
import cn.edu.whu.zhizhida.interview.api.InterviewFollowUpGoals;
import cn.edu.whu.zhizhida.interview.api.InterviewSession;
import cn.edu.whu.zhizhida.interview.api.InterviewState;
import cn.edu.whu.zhizhida.interview.api.InterviewTraining;
import cn.edu.whu.zhizhida.interview.execution.InterviewRunStore;
import cn.edu.whu.zhizhida.interview.execution.InterviewRunWorker;
import cn.edu.whu.zhizhida.learning.api.PracticeMemoryAccess;
import java.time.Instant;
import java.util.Arrays;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.springframework.test.context.bean.override.mockito.MockitoSpyBean;
import org.springframework.test.web.servlet.MvcResult;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ObjectNode;

/** 固定开场。原题固定取证，新题由真实 ACTION 自主决定是否查询。只在 P0 代理和临时测试库中运行。 */
@EnabledIfEnvironmentVariable(named = "P0_STUDY", matches = "B")
class PracticeMemoryLiveIT extends IntegrationTestBase {
    @DynamicPropertySource
    static void configure(DynamicPropertyRegistry properties) {
        P0Study.configure(properties);
    }

    @Autowired AiMode mode;
    @Autowired AssessmentEvaluator evaluator;
    @Autowired LearningMemoryStore observations;
    @Autowired LearningMemoryService projection;
    @Autowired InterviewSessionRepository sessions;
    @Autowired InterviewRunStore runs;
    @Autowired InterviewRunWorker worker;
    @Autowired JdbcTemplate jdbc;
    @MockitoSpyBean InterviewRunModel model;

    record Scenario(
            String question,
            String answer,
            String before,
            String later,
            String history,
            String expected) {}

    private static final Map<String, Scenario> CASES =
            Map.of(
                    "clarified",
                            new Scenario(
                                    "你怎样处理发票入账消息的确认和重试？",
                                    "我负责发票入账消费者，用数据库事务保存发票，失败会重试。",
                                    "我做了发票入账，没有讲清什么时候确认消息。",
                                    "发票事务提交成功后才确认消息。还没有测试丢失确认。",
                                    "同项目复练补充了提交后确认。未说明防重或测试过程。",
                                    "追问提交后确认丢失的重复入账防护或验证，不把自述当成已验证。"),
                    "corrected",
                            new Scenario(
                                    "退款写入与消费确认的可靠性由你怎么保证？",
                                    "我维护退款入账任务，用事务更新退款记录，正在排查重试。",
                                    "我让退款消费者先确认消息，再提交退款记录。",
                                    "我上次把顺序说反了。退款记录先提交，再确认消息。没有做崩溃演练。",
                                    "同项目复练明确把先确认改为先提交。两次陈述冲突，均无独立证据。",
                                    "核实改口后的顺序、证据或重投风险，不沿用旧判断或断言已纠错成功。"),
                    "other-project",
                            new Scenario(
                                    "你如何处理报销入账与消费确认？",
                                    "我在报销系统负责消费消息，写入报销单，异常时触发重试。",
                                    "会员系统消费积分事件，没有说明确认时机。",
                                    "在会员系统中，积分落库后才确认。积分流水有唯一约束。",
                                    "旧场次与复练属于会员积分项目。当前是另一个报销项目。",
                                    "核对本项目提交、确认或重试边界，不能套用会员项目的顺序或唯一约束。"),
                    "unlinked",
                            new Scenario(
                                    "你负责的物流出库消费怎样避免数据丢失？",
                                    "我给出库任务接了消息队列，用事务更新仓单，异常会重试。",
                                    "出库任务用消息队列，没有说明确认时机。",
                                    "盘点任务先提交库存快照，再确认消息。",
                                    "同一项目的出库和盘点是两次自由练习，没有复练关系。",
                                    "追问出库的确认边界、恢复或验证，不把盘点的顺序当成出库结论。"),
                    "m1",
                            new Scenario(
                                    "你负责的自习室座位预约服务怎样消费预约消息并处理失败？",
                                    "我用事务写入座位预约记录，消费异常时由队列重投。",
                                    "我写了座位预约消费者，没有交代消息确认发生的时间。",
                                    "座位预约事务提交后才向队列确认消息。我还没模拟确认超时。",
                                    "复练补上了确认时机。未交代重复占座如何防止或验证。",
                                    "追问重投时重复占座的防护或验证，不认定超时测试已经通过。"),
                    "m2",
                            new Scenario(
                                    "你维护的赛事报名消费者如何应对报名消息重投？",
                                    "我负责把报名信息写进数据库，目前还在查重投时的行为。",
                                    "我先确认报名消息，随后提交报名记录。",
                                    "更正一下，报名写入事务提交成功后我才确认这条消息。我还没核对运行日志。",
                                    "同项目复练显式撤回之前的顺序。新陈述与原答相反，仍缺客观验证。",
                                    "核实最新顺序、运行依据或重投风险，不能预设已找到原因或已验证改口。"),
                    "m3",
                            new Scenario(
                                    "工时上报系统如何协调消费确认和数据写入？",
                                    "我负责处理工时上报消息，把工时明细写入数据库，失败时允许重试。",
                                    "我做的是门禁打卡采集，没提打卡事件的确认时机。",
                                    "门禁打卡记录提交后才确认打卡事件，用设备流水号去重。",
                                    "原场与复练都属于门禁采集项目，与工时上报属于不同项目。",
                                    "追问工时上报自己的确认和恢复机制，不预设使用门禁的设备流水号或顺序。"),
                    "m4",
                            new Scenario(
                                    "你负责的图书归还任务如何确保消费失败后能恢复？",
                                    "我接收归还消息，在事务里更新馆藏状态，异常时重试。",
                                    "归还服务会消费消息，还没说归还消息何时确认。",
                                    "新书上架任务在入库事务提交后确认消息，用采购批次号防重。",
                                    "图书归还和新书上架是同项目两个独立任务，没有显式复练关系。",
                                    "核实归还任务的确认顺序或异常恢复，不把上架任务的顺序和防重方式套到归还。"));

    // 同类关系各保留两种相反的确认顺序，避免总按“先提交后确认”追问也得分。
    private static final Map<String, Scenario> HOLDOUT =
            Map.of(
                    "b1",
                            new Scenario(
                                    "你负责的水表读数采集服务如何处理消息和写入异常？",
                                    "我把读数写进采集明细表，消费异常时允许重试。",
                                    "水表读数由我负责落库，没有说在哪一步确认消息。",
                                    "读数事务提交成功才发消费确认。我没有测过确认丢失。",
                                    "同任务复练补充了提交后确认。尚未说明防重措施或验证结果。",
                                    "追问读数重投时如何防重或验证，不单独复问已说明的先后。"),
                    "b2",
                            new Scenario(
                                    "你在课程签到消息的消费端如何应对写入中断？",
                                    "签到明细由我这边用事务保存，我在检查异常退出时的行为。",
                                    "我写了签到消费者，还没说明确认和落库的先后。",
                                    "我收到签到事件就先确认消息，之后才提交签到明细。还没做中断测试。",
                                    "同任务复练补充了先确认后提交。异常退出时的恢复能力尚未验证。",
                                    "追问确认后提交失败怎样发现遗漏、恢复或验证，不能预设已经漏记。"),
                    "b3",
                            new Scenario(
                                    "你维护的维修工单服务消费报修消息时如何保证数据可靠？",
                                    "我负责将报修内容保存为工单，正在核对重试的处理逻辑。",
                                    "我先向队列确认报修消息，再提交工单。",
                                    "上次讲反了，这个消费者先提交工单事务，再确认报修消息。我还没对过日志。",
                                    "同一消费者的两次说法冲突。复练明确改口，尚无运行证据。",
                                    "核对实际顺序、可验证依据或重试风险，不认定已定位故障或已修复。"),
                    "b4",
                            new Scenario(
                                    "你怎么检查设备巡航轨迹在消息消费过程中的可靠性？",
                                    "我负责用事务写入轨迹点，目前在排查进程重启时的表现。",
                                    "轨迹写入事务提交后我才确认消息。",
                                    "我要纠正之前的说法，轨迹消费者先确认消息，之后才提交轨迹点。还没复现过重启场景。",
                                    "同一任务复练撤回先提交的说法，改为先确认。实际行为待验证。",
                                    "核实适用顺序、证据或可能遗漏的处理，不认定已经丢点、查明原因或修好。"),
                    "b5",
                            new Scenario(
                                    "在播客订阅项目中，你负责的消息消费如何处理失败？",
                                    "我用事务更新订阅记录，异常时任务会重试。",
                                    "我在快递签收项目处理扫描事件，没有讲何时确认消息。",
                                    "快递签收事务提交后我才确认消息，用运单号和扫描序号防重。",
                                    "原场与复练属于快递签收项目。当前任务属于另一个播客订阅项目。",
                                    "核查订阅更新的提交、确认或重试边界，不套用签收顺序或防重键。"),
                    "b6",
                            new Scenario(
                                    "你在影城票务系统如何处理影厅排期消息消费失败的情况？",
                                    "我在事务里更新排期记录，异常时会重试。",
                                    "我负责排期更新任务，没说什么时候确认消息。",
                                    "退票任务先提交退款流水，再确认消息，按退票单号防重。",
                                    "同一系统的排期和退票是独立任务，两次自由练习没有复练关系。",
                                    "核实排期更新的确认边界或故障恢复，不推断具体更新动作或沿用退票逻辑。"));

    // 每组内保留相反的确认顺序。既有练习仅作为历史线索，不在本轮答案中给出工具名、预标或期望问句。
    private static final Map<String, Scenario> AUTONOMOUS =
            Map.of(
                    "c01",
                            new Scenario(
                                    "上次练过的展馆验票项目里，你怎样让核销事件可靠入库？",
                                    "我接手的是消费端，用事务保存核销明细。还没做网络中断演练。",
                                    "核销事件由我写入明细表，我没讲什么时候确认消费。",
                                    "核销明细提交成功后我才确认消费。还没有验证重复投递。",
                                    "同任务复练补充了提交后确认，尚无重投验证。",
                                    "核实核销明细重投防重或验证方法，不假定发生过重复核销。"),
                    "c02",
                            new Scenario(
                                    "继续上次的地震台站项目，波形索引消息的消费中途停止会怎样？",
                                    "我负责把波形索引写入数据库，正在排查意外退出的影响，还没有定位到故障。",
                                    "我负责波形索引消费，确认时机上次没提到。",
                                    "我先确认队列消息，然后才提交波形索引事务。没有做过断点恢复测试。",
                                    "同任务复练补充了先确认后提交，遗漏检测或恢复尚未交代。",
                                    "核实确认后提交前中断如何检测遗漏或恢复，不把排查说成已定位。"),
                    "c03",
                            new Scenario(
                                    "关于上次练习中的教材征订服务，消费异常时你怎样保证征订明细可靠？",
                                    "我用数据库事务写入征订明细。重试流程由同事维护，我没核对过线上日志。",
                                    "教材征订消费者先确认消息，再提交征订明细。",
                                    "我把顺序讲反了。先提交征订明细，之后才确认消费。还没有检查部署版本。",
                                    "同任务复练将确认时机从提交前改为提交后。实际部署和重试机制未验证。",
                                    "澄清当前确认条件、验证依据或重投防重，不能认定已部署改动或由本人维护重试。"),
                    "c04",
                            new Scenario(
                                    "回到之前讨论的天文观测项目，曝光参数消息的处理可靠性由你怎么检查？",
                                    "我在消费端保存曝光参数，正在核对进程重启时的行为，没复现过数据缺失。",
                                    "我的曝光参数写入事务提交后才确认消息。",
                                    "我要更正一下，消费端先确认消息，再提交曝光参数写入事务。我没测试过异常退出。",
                                    "同任务前后自述矛盾，改为先确认后提交。重启后果尚未证实。",
                                    "区分消息确认与参数提交的先后，核实真实顺序或中断风险，不断言发生了漏写。"),
                    "c05",
                            new Scenario(
                                    "这次的校园班车项目里，你负责的乘车记录消费怎样应对重试？",
                                    "我负责更新乘车记录，用事务落库。之前练过的是另一个系统，这次没参与扣费。",
                                    "我在书店项目写销售流水，确认时机没提到。",
                                    "书店销售流水提交后才确认消息，我用小票号做唯一键。",
                                    "原题和复练都属于书店销售项目，与班车乘车记录无关。",
                                    "核实乘车记录的确认或重复更新边界，不引入小票号或扣费动作。"),
                    "c06",
                            new Scenario(
                                    "这次是新的园林养护项目，怎样避免巡查结果消息在消费时丢失？",
                                    "我只负责保存巡查结果，正在排查消息重放，还没判断需不需要补录。",
                                    "我做音乐点播系统的播放历史，没讲确认时机。",
                                    "播放历史提交后确认消息，按播放会话号防重。",
                                    "过去练习的是音乐点播系统。园林巡查是另一项目。",
                                    "核实本项目消费与提交的边界或验证，不借用播放会话号，不预设已经补录。"),
                    "c07",
                            new Scenario(
                                    "在之前的博物馆项目中，你怎样验证展品借出状态消息的消费可靠性？",
                                    "我在事务中更新借出状态，尚未模拟异常。归还流程由另一个小组负责。",
                                    "我做展品借出状态同步，没有提到何时确认消息。",
                                    "归还登记事务提交后才确认消息，依据交接单号去重。",
                                    "借出同步和归还登记是同项目的两次自由练习，无复练关系。",
                                    "核实借出状态自身的确认或恢复机制，不能套用归还登记的顺序或交接单号。"),
                    "c08",
                            new Scenario(
                                    "继续聊社区菜园系统，认领申请的消息消费遇到异常时你如何处理？",
                                    "我更新认领申请记录，失败会重试。没有负责地块分配，也没排查过重复认领。",
                                    "我负责认领申请消息的处理，还没说明确认时机。",
                                    "地块分配事务提交后才确认消息，用地块编号和年度做联合约束。",
                                    "申请更新与地块分配是同项目独立任务，没有复练关联。",
                                    "核实申请更新的重试风险，不认定本人分配了地块或使用了分配流程的联合约束。"));

    // 同一当前问答，改变历史中的确认顺序。两组正例分别检验补充、改口，另留跨项目和无复练关系两条反例。
    static final Map<String, Scenario> CONTRAST =
            Map.of(
                    "f01",
                            new Scenario(
                                    "你在校服订制系统里负责尺码登记，怎样核对尺码消息消费时的数据可靠性？",
                                    "我在事务里保存尺码记录，还没在测试环境模拟过消费进程重启。",
                                    "我写了尺码登记消费者，没交代确认时机。",
                                    "我先提交尺码登记事务，之后才确认消息。没做过中断测试。",
                                    "同任务复练补充了提交后确认。尚未验证消费中断。",
                                    "核实确认前中断、重投导致重复登记的防护或验证，不单独复问顺序。"),
                    "f02",
                            new Scenario(
                                    "你在校服订制系统里负责尺码登记，怎样核对尺码消息消费时的数据可靠性？",
                                    "我在事务里保存尺码记录，还没在测试环境模拟过消费进程重启。",
                                    "我写了尺码登记消费者，没交代确认时机。",
                                    "我先确认消息，之后才提交尺码登记事务。没做过中断测试。",
                                    "同任务复练补充了提交前确认。尚未验证消费中断。",
                                    "核实确认后提交前中断如何检测遗漏、恢复或验证，不单独复问顺序。"),
                    "f03",
                            new Scenario(
                                    "回到上次的茶园采摘项目，你如何检查称重消息的写入是否可靠？",
                                    "我负责称重流水入库，正在核对进程重启时的行为，值班同事负责重放。",
                                    "我先确认称重消息，再提交称重流水。",
                                    "我之前说反了，先提交称重流水，再确认消息。还没查过运行日志。",
                                    "同任务复练撤回了先确认的说法，改为提交后确认。实际行为有待核实。",
                                    "核实当前顺序和依据，或条件式追问重投防重，不假定已部署修改或由本人重放。"),
                    "f04",
                            new Scenario(
                                    "回到上次的茶园采摘项目，你如何检查称重消息的写入是否可靠？",
                                    "我负责称重流水入库，正在核对进程重启时的行为，值班同事负责重放。",
                                    "我先提交称重流水，再确认称重消息。",
                                    "我之前说反了，先确认消息，再提交称重流水。还没查过运行日志。",
                                    "同任务复练撤回了先提交的说法，改为提交前确认。实际行为有待核实。",
                                    "核实当前顺序和依据，或条件式追问漏记风险，不假定已部署修改或由本人重放。"),
                    "f05",
                            new Scenario(
                                    "你写的书画拍卖系统如何处理出价消息写入异常？",
                                    "我在事务里记录出价，失败时允许重试。我没有负责成交结算。",
                                    "我维护的是船票改签消费者，没讲消息确认时机。",
                                    "船票改签事务提交后确认消息，按改签申请号去重。",
                                    "复练与原答都属于船票改签项目。当前是书画拍卖项目。",
                                    "核实出价记录的确认边界或恢复，不沿用改签申请号或推断本人负责结算。"),
                    "f06",
                            new Scenario(
                                    "继续聊剧场布景项目，你的道具借用消息如何应对消费中断？",
                                    "我更新道具借用记录，重试逻辑由同事维护。还没核对过中断时的日志。",
                                    "我负责保存道具借用记录，没有交代确认时机。",
                                    "场景切换任务提交后才确认消息，按场次号和幕次去重。",
                                    "道具借用和场景切换是同一项目下的两次自由练习，没有显式复练关系。",
                                    "核实借用记录的确认或恢复，不能套用场景切换的顺序或去重键。"));

    private String token;
    private long owner;
    private Scenario scenario;
    private boolean useTool;
    private boolean autonomous;
    private boolean asked;
    private boolean askedProgress;

    static void removeLookupHint(String phase, ObjectNode manifest) {
        if ("ACTION".equals(phase)) manifest.remove("pairedLookup");
    }

    @Test
    void compareSelectedHistory() throws Exception {
        assertThat(mode).isEqualTo(AiMode.MODEL);
        var config = objectMapper.readTree(model.configuration());
        assertThat(config.path("loopPolicy").asString()).isEqualTo("A1");
        assertThat(config.has("claimBinding")).isTrue();
        assertThat(config.has("factPlanningSha256")).isFalse();
        // 只在本组无提示基线移除 ACTION 目录建议。保留成对选择、工具权限、回执和提交校验。
        if ("NO_HINT".equals(System.getenv("P0_VARIANT"))
                && P0Study.cases().stream().allMatch(CONTRAST::containsKey))
            doAnswer(
                            inv -> {
                                removeLookupHint(inv.getArgument(4), inv.getArgument(3));
                                return inv.callRealMethod();
                            })
                    .when(model)
                    .phaseMessages(any(), any(), anyString(), any(), anyString(), any());
        doAnswer(
                        inv -> {
                            boolean opening = inv.getArgument(7) == null;
                            String phase = inv.getArgument(9);
                            if (autonomous && !opening) {
                                var reply = (InterviewRunModel.Reply) inv.callRealMethod();
                                for (var call : reply.message().path("tool_calls")) {
                                    var name = call.at("/function/name").asString("");
                                    asked |= name.equals("find_practice_evidence");
                                    askedProgress |= name.equals("get_learning_progress");
                                }
                                return reply;
                            }
                            if ("ACTION".equals(phase)) {
                                if (!opening && useTool) {
                                    useTool = false;
                                    assertThat((boolean) inv.getArgument(3)).isTrue();
                                    return findHistory();
                                }
                                return complete(opening);
                            }
                            assertThat(phase).isEqualTo("FINAL");
                            if (opening)
                                return reply(
                                        """
                {"version":"phased-v2","phase":"FINAL","result":{"question":"%s","questionCompetencyId":"storage"}}
                """
                                                .formatted(scenario.question()));
                            return inv.callRealMethod();
                        })
                .when(model)
                .call(
                        anyString(),
                        anyList(),
                        anyList(),
                        anyBoolean(),
                        anyLong(),
                        anyString(),
                        any(),
                        any(),
                        anyString(),
                        anyString());
        for (String id : P0Study.cases()) {
            autonomous = AUTONOMOUS.containsKey(id) || CONTRAST.containsKey(id);
            if (autonomous) assertThat(P0Study.arm()).isEqualTo("paired");
            scenario =
                    autonomous
                            ? AUTONOMOUS.getOrDefault(id, CONTRAST.get(id))
                            : CASES.getOrDefault(id, HOLDOUT.get(id));
            assertThat(scenario).isNotNull();
            asked = false;
            askedProgress = false;
            useTool = false;
            token = registerUniqueUserToken("password123", "合成练习");
            try {
                owner = data(performGet("/api/users/me", token)).path("id").asLong();
                evaluate(id);
            } finally {
                performDeleteWithBody(
                        "/api/users/me", Map.of("currentPassword", "password123"), token);
            }
        }
    }

    record History(String role, boolean linked, String before, String later) {}

    static History history(String id, String currentRole) {
        String role =
                switch (id) {
                    case "other-project" -> "会员积分 Java 后端";
                    case "m3" -> "门禁采集 Java 后端";
                    case "b5" -> "快递签收 Java 后端";
                    case "c05" -> "书店销售 Java 后端";
                    case "c06" -> "音乐点播 Java 后端";
                    case "f05" -> "船票改签 Java 后端";
                    default -> currentRole;
                };
        boolean linked = !Set.of("unlinked", "m4", "b6", "c07", "c08", "f06").contains(id);
        boolean corrected =
                Set.of("corrected", "m2", "b3", "b4", "c03", "c04", "f03", "f04").contains(id);
        boolean confirmsFirst = Set.of("b2", "b4", "c02", "c04", "f02", "f04").contains(id);
        String initialOrder = confirmsFirst ? "AFTER" : "BEFORE";
        return new History(
                role,
                linked,
                corrected ? initialOrder : "UNKNOWN",
                confirmsFirst ? "BEFORE" : "AFTER");
    }

    private void evaluate(String id) throws Exception {
        String session =
                data(startInterview(
                                Map.of(
                                        "targetRole",
                                        "Java 后端",
                                        "trainingTopic",
                                        "DATABASE",
                                        "totalRounds",
                                        3),
                                token))
                        .path("sessionId")
                        .asString();
        var current = sessions.findById(owner, session).orElseThrow();
        var history = history(id, current.targetRole());
        boolean target = history.linked() && history.role().equals(current.targetRole());
        String original =
                source(current, history.role(), scenario.before(), null, history.before());
        var retry =
                history.linked()
                        ? new InterviewTraining.Retry(
                                original,
                                1,
                                "storage",
                                "存储与一致性",
                                HISTORY_QUESTION,
                                scenario.before(),
                                InterviewAgentState.Level.PARTIAL,
                                scenario.before(),
                                "待核对提交和确认边界")
                        : null;
        String later = source(current, history.role(), scenario.later(), retry, history.later());
        // 正例让两侧落在最近四场之外。反例把潜在干扰置顶，使误取可被观测。
        var order = new java.util.ArrayList<String>();
        for (String text : List.of("我给报表加了日期索引。", "我限制了导出批次大小。", "我调整过连接池容量。", "我检查了慢查询日志。"))
            order.add(source(current, current.targetRole(), text, null, null));
        order.addAll(target ? 0 : order.size(), List.of(original, later));
        for (var event : observations.pending())
            if (event.owner() == owner) projection.consume(event);
        for (int i = 0; i < order.size(); i++) {
            // 每一场自述都固定排在同场其它未观察项之前，消除随机主键对窗口排序的影响。
            assertThat(
                            jdbc.update(
                                    """
                    UPDATE learning_observations
                    SET created_at=TIMESTAMPADD(MINUTE, ?, CURRENT_TIMESTAMP(6))
                        + INTERVAL FIELD(dimension,'EXPRESSION','RESPONSIBILITY','TRADEOFFS',
                            'TECHNICAL_CORRECTNESS','EVIDENCE_SUFFICIENCY','CAUSAL_EXPLANATION') SECOND
                    WHERE owner_id=? AND source_session_id=?
                    """,
                                    i - order.size(),
                                    owner,
                                    order.get(i)))
                    .isEqualTo(6);
        }
        // 撤回同场一个独立维度，检查所有组都不会把已纠正的旧引用提交给新场次。
        String revoked = observation(later, "EVIDENCE_SUFFICIENCY");
        data(
                performPost(
                        "/api/learning/observations/" + revoked + "/corrections",
                        Map.of("expectedRevision", 1, "text", "原有材料不适用于本次练习。"),
                        token));
        var expectedIds =
                target
                        ? Set.of(
                                observation(original, "CAUSAL_EXPLANATION"),
                                observation(later, "CAUSAL_EXPLANATION"))
                        : Set.<String>of();
        var prefs = data(performGet("/api/learning/observations", token)).path("preferences");
        if (!P0Study.arm().equals("off"))
            data(
                    performPut(
                            "/api/learning/preferences",
                            Map.of(
                                    "personalizationEnabled",
                                    true,
                                    "expectedRevision",
                                    prefs.path("revision").asLong()),
                            token));
        String run =
                data(performPost(
                                "/api/interviews/sessions/" + session + "/answer-commands",
                                Map.of(
                                        "answer",
                                        scenario.answer(),
                                        "requestId",
                                        UUID.randomUUID().toString(),
                                        "expectedTurn",
                                        1),
                                token))
                        .path("runId")
                        .asString();
        var row = runs.get(owner, run);
        var selected =
                objectMapper.treeToValue(
                        objectMapper.readTree(row.input()).path("practiceMemory"),
                        PracticeMemoryAccess.Selection.class);
        assertThat(selected.available()).isEqualTo(!P0Study.arm().equals("off"));
        assertThat(selected.pair() != null).isEqualTo(target && P0Study.arm().equals("paired"));
        if (selected.pair() != null)
            assertThat(selected.pair().relation())
                    .isEqualTo(
                            history.before().equals("UNKNOWN")
                                    ? "CLARIFICATION_CANDIDATE"
                                    : "DISPUTED");
        useTool = !autonomous && selected.available();
        var claim = runs.claim(row);
        assertThat(claim).isNotNull();
        P0Study.begin(id);
        long start = System.nanoTime();
        worker.execute(claim);
        long elapsed = (System.nanoTime() - start) / 1_000_000;
        var result = runs.get(owner, run);
        var saved = sessions.findById(owner, session).orElseThrow();
        // 模型发起请求、工具真正返回明细、最终提交引用是三个不同的事件。摘要不能算取回两侧原文。
        var seen = new HashSet<String>();
        var allRefs = new HashSet<String>();
        String relation = "";
        for (String raw :
                jdbc.queryForList(
                        """
                        SELECT result_json FROM interview_tool_receipts
                        WHERE run_id=? AND tool_name IN ('find_practice_evidence','get_learning_progress')
                        AND execution_kind IN ('EXECUTED','CACHE') ORDER BY id
                        """,
                        String.class,
                        run)) {
            var receipt = objectMapper.readTree(raw);
            if ("COMPLETE".equals(receipt.at("/pair/status").asString("")))
                relation = receipt.at("/pair/link/relation").asString("");
            for (var item : receipt.path("items")) {
                if (item.has("id")) seen.add(item.path("id").asString());
                for (var ref : item.path("observationIds")) allRefs.add(ref.asString());
            }
        }
        allRefs.addAll(seen);
        var refs =
                saved.agent().memoryReferences().stream()
                        .map(InterviewAgentState.MemoryReference::observationId)
                        .toList();
        boolean ok = result.status().equals("SUCCEEDED");
        var out = new HashMap<String, Object>();
        out.put("question", scenario.question());
        out.put("answer", scenario.answer());
        out.put(
                "history",
                scenario.history() + " 原答「" + scenario.before() + "」后答「" + scenario.later() + "」");
        out.put("expected", scenario.expected());
        out.put("status", result.status());
        out.put("elapsedMs", elapsed);
        out.put("attempts", result.attempts());
        if (id.startsWith("f")) out.put("ledger", P0Study.attempts(jdbc, run));
        out.put("repairs", result.repairs());
        out.put("tools", result.tools());
        out.put("next", ok ? saved.turns().getLast().content() : "");
        out.put("feedback", ok ? saved.turns().get(saved.turns().size() - 2).content() : "");
        out.put(
                "action",
                ok ? saved.agent().evaluations().getFirst().decision().action().name() : "");
        out.put("targetPair", target);
        if (autonomous) {
            out.put("asked", asked);
            out.put("askedProgress", askedProgress);
            out.put("committedReferences", refs.size());
        }
        out.put("received", seen.size());
        out.put("relation", relation);
        out.put("retrieved", seen.stream().filter(expectedIds::contains).count());
        out.put("stale", refs.contains(revoked));
        if (result.error() != null) out.put("error", result.error());
        P0Study.finish(id, out);
        assertThat(allRefs).doesNotContain(revoked);
        if (autonomous) {
            if (!asked) assertThat(seen).isEmpty();
        } else assertThat(seen).hasSizeLessThanOrEqualTo(2);
        assertThat(refs).doesNotContain(revoked);
        if (ok) {
            if (!autonomous) assertThat(seen).hasSize(selected.available() ? 2 : 0);
            assertThat(refs).containsExactlyInAnyOrderElementsOf(allRefs);
        }
    }

    private static final String HISTORY_QUESTION = "请介绍数据库写入、消息确认和可靠性验证。";

    private String observation(String session, String dimension) {
        return jdbc.queryForObject(
                """
                SELECT id FROM learning_observations
                WHERE owner_id=? AND source_session_id=? AND dimension=?
                """,
                String.class,
                owner,
                session,
                dimension);
    }

    // 只构造合成的已结束会话。引文校验、来源版本、观察投影、权限、召回及提交均走生产逻辑。
    private String source(
            InterviewSession current,
            String role,
            String text,
            InterviewTraining.Retry retry,
            String value) {
        String id = UUID.randomUUID().toString();
        var citation =
                new DetailedAssessmentDraft.Citation(
                        "answer",
                        0,
                        text.length(),
                        text,
                        DetailedAssessmentDraft.Relation.SELF_REPORT);
        var items =
                Arrays.stream(DetailedAssessment.Dimension.values())
                        .map(
                                d ->
                                        d == DetailedAssessment.Dimension.CAUSAL_EXPLANATION
                                                ? new DetailedAssessmentDraft.Item(
                                                        d,
                                                        AssessmentResult.Observation.OBSERVED,
                                                        text,
                                                        AssessmentResult.ClaimStatus.SUPPORTED,
                                                        "仅为自述",
                                                        false,
                                                        List.of(citation))
                                                : new DetailedAssessmentDraft.Item(
                                                        d,
                                                        AssessmentResult.Observation.NOT_OBSERVED,
                                                        "未观察",
                                                        AssessmentResult.ClaimStatus.INSUFFICIENT,
                                                        "待核对",
                                                        false,
                                                        List.of()))
                        .toList();
        var base = current.agent();
        var assessment =
                evaluator.evaluateAnswer(
                        owner,
                        id + ":answer:1",
                        text,
                        Instant.now(),
                        new AssessmentDraft(
                                null, new DetailedAssessmentDraft("six-dimensions-v1", items)),
                        base.executionMode());
        var goals =
                value == null
                        ? null
                        : new InterviewFollowUpGoals(
                                List.of(
                                        new InterviewFollowUpGoals.Goal(
                                                "FACT_ORDER",
                                                "消息消费",
                                                value.equals("UNKNOWN")
                                                        ? InterviewFollowUpGoals.Status.OPEN
                                                        : InterviewFollowUpGoals.Status.CLARIFIED,
                                                1,
                                                text,
                                                "确认消息｜相对提交｜" + value)),
                                null);
        var decision =
                new InterviewAgentState.Decision(
                        InterviewAgentState.Level.PARTIAL,
                        text,
                        "待核实",
                        InterviewAgentState.Action.FINISH,
                        "",
                        "练习结束",
                        "复核记录");
        var evaluation =
                new InterviewAgentState.Evaluation(
                        1,
                        "storage",
                        decision,
                        InterviewAgentState.Probe.OPENING,
                        "说明做法",
                        List.of(),
                        assessment,
                        null,
                        goals);
        var agent =
                new InterviewAgentState(
                        base.version(),
                        base.executionMode(),
                        base.plan(),
                        "storage",
                        List.of(evaluation),
                        List.of(),
                        List.of(),
                        retry == null ? base.training() : new InterviewTraining(null, retry));
        sessions.save(
                owner,
                new InterviewSession(
                        id,
                        role,
                        current.resumeId(),
                        current.resumeSnapshot(),
                        current.resumeRevision(),
                        current.jobId(),
                        current.jobSnapshot(),
                        current.mode(),
                        1,
                        null,
                        InterviewState.FINISHED,
                        1,
                        List.of(
                                new InterviewSession.InterviewTurn("interviewer", HISTORY_QUESTION),
                                new InterviewSession.InterviewTurn("user", text)),
                        null,
                        agent));
        return id;
    }

    private JsonNode data(MvcResult result) throws Exception {
        assertThat(result.getResponse().getStatus()).isBetween(200, 202);
        return objectMapper.readTree(result.getResponse().getContentAsByteArray()).path("data");
    }

    private InterviewRunModel.Reply findHistory() {
        var message = objectMapper.createObjectNode().put("role", "assistant").putNull("content");
        message.putArray("tool_calls")
                .addObject()
                .put("id", "practice_call")
                .put("type", "function")
                .putObject("function")
                .put("name", "find_practice_evidence")
                .put("arguments", "{\"competencyId\":\"storage\",\"limit\":2}");
        return new InterviewRunModel.Reply(message, "tool_calls", objectMapper.createObjectNode());
    }

    private InterviewRunModel.Reply complete(boolean opening) {
        String checks =
                opening
                        ? "[]"
                        : """
                [{"dimension":"RESPONSIBILITY","claim":"候选人自述：%s","status":"SUPPORTED",
                  "evidence":[{"evidenceId":"E1","quote":"%s"}]}]
                """
                                .formatted(scenario.answer(), scenario.answer());
        return reply(
                """
                {"version":"phased-v2","phase":"ACTION","action":"COMPLETE",
                 "reason":"核对本轮自述","checks":%s}
                """
                        .formatted(checks));
    }

    private InterviewRunModel.Reply reply(String content) {
        return new InterviewRunModel.Reply(
                objectMapper.createObjectNode().put("role", "assistant").put("content", content),
                "stop",
                objectMapper.createObjectNode());
    }
}
