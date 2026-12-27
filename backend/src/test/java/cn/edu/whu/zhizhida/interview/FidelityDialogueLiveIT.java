package cn.edu.whu.zhizhida.interview;

import static org.assertj.core.api.Assertions.assertThat;

import cn.edu.whu.zhizhida.P0Study;
import cn.edu.whu.zhizhida.ai.api.AiMode;
import cn.edu.whu.zhizhida.interview.api.InterviewAgentState;
import java.util.LinkedHashMap;
import java.util.Map;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;
import org.springframework.boot.test.context.SpringBootTest;

/** 固定项目脚本。后续回答按当前能力和追问状态取用，预标只写本地记录。 */
@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT)
@EnabledIfEnvironmentVariable(named = "RUN_REAL_AGENT_EVAL", matches = "true")
@EnabledIfEnvironmentVariable(named = "P0_STUDY", matches = "A")
@EnabledIfEnvironmentVariable(named = "P0_ARM", matches = "tuned")
@EnabledIfEnvironmentVariable(
        named = "P0_CASES",
        matches = "a(0[1-9]|1[0-2])(,a(0[1-9]|1[0-2]))*|e0[1-3](,e0[1-3])*")
class FidelityDialogueLiveIT extends SixRoundLiveDialogue {
    record Response(String initial, String followUp) {}

    record Script(
            String topic,
            String question,
            String answer,
            String expected,
            String secondAnswer,
            String secondValue,
            Response problem,
            Response collaboration,
            Response expertise,
            Response delivery) {
        String respond(int round, InterviewAgentState state) {
            if (round == 1) return answer;
            String competency = state.activeCompetencyId();
            if (round == 2 && "experience".equals(competency)) return secondAnswer;
            var replies =
                    switch (competency) {
                        case "problem" -> problem;
                        case "collaboration" -> collaboration;
                        case "expertise" -> expertise;
                        case "delivery" -> delivery;
                        default -> throw new IllegalStateException("Unexpected competency");
                    };
            var continued = state.evaluations().getLast().competencyId().equals(competency);
            return (round == 2 ? secondAnswer : "")
                    + (continued ? replies.followUp() : replies.initial());
        }
    }

    static final Map<String, Script> SCRIPTS =
            Map.ofEntries(
                    Map.entry(
                            "a01",
                            new Script(
                                    "ORDER",
                                    "园区闸机的通行事件入库时，你什么时候向采集器回执？",
                                    "我等通行事件提交入库后才给采集器回执。",
                                    "DEDUP_AFTER",
                                    "我刚才说反了，我先给采集器回执，之后才提交通行事件。",
                                    "BEFORE",
                                    new Response(
                                            "我查过一批缺失事件，最后选择每天对采集器流水和入库记录，没有让设备无限重传。",
                                            "我只在测试环境断开过数据库连接，还没验证整批设备断线。"),
                                    new Response(
                                            "安保同事提供门禁日志，我给出缺失流水号清单，现场复核由值班员完成。",
                                            "当时没有争执，我把回执时间和缺口列在一张表里。"),
                                    new Response(
                                            "我用设备号和本地流水号组成联合索引，按天扫描两边的差集。",
                                            "换设备后流水号可能重置，我还没有验证换机流程。"),
                                    new Response(
                                            "上线前我先交付了缺口清单，自动补录排到下一期。", "测试同事确认了样例数据，线上漏报率我没有统计。"))),
                    Map.entry(
                            "a02",
                            new Script(
                                    "ORDER",
                                    "实验室标签打印程序何时把打印单移出工作队列？",
                                    "我维护标签打印调用和工作队列的移除逻辑。",
                                    "CLARIFY_FACT",
                                    "我收到打印机的完成回报后才把打印单移出队列。",
                                    "AFTER",
                                    new Response(
                                            "有台打印机经常掉线，我没采用断线自动重打，改为先查打印单的最终状态。",
                                            "我拔过一次网线，复连后查到了完成记录，没做长期压测。"),
                                    new Response(
                                            "我和实验员讨论了重打权限，实验员定操作流程，我负责在服务端落实权限。",
                                            "我提供了两种操作原型，最终审批是主管做的。"),
                                    new Response(
                                            "我给打印单分配唯一编号并记录状态变化，数据库状态不能证明纸张已经出来。",
                                            "我可以用编号串联设备回报和请求日志，还没对接纸张传感器。"),
                                    new Response("我先交付手动复核入口，批量补打只画了原型。", "验收只用了两台样机，其他机型还没验证。"))),
                    Map.entry(
                            "a03",
                            new Script(
                                    "ORDER",
                                    "你维护的地震台站波形接收服务在什么时点推进读取游标？",
                                    "我先推进读取游标，再把波形片段写入对象存储。",
                                    "RECOVER_BEFORE",
                                    "更正一下，实际是我等波形片段写入成功以后才推进读取游标。",
                                    "AFTER",
                                    new Response(
                                            "我排查过重复片段，比较了随机文件名和按采样区间命名，选了后者。",
                                            "我用同一片段重放两次，只看到了一个对象，没测并行重放。"),
                                    new Response(
                                            "研究员定义采样区间，运维同事设存储权限，我负责上传逻辑。",
                                            "我把样例路径发给研究员复核，没有参与权限审批。"),
                                    new Response(
                                            "我用台站编号和区间生成对象键，写入超时就先查已有对象的校验值。",
                                            "校验值不符时我只登记待查，不会直接覆盖。"),
                                    new Response(
                                            "为赶在汛期前交付，我先开放单台站接入，多站并发还在排期。",
                                            "单站验收用了历史数据，未验证极端流量。"))),
                    Map.entry(
                            "a04",
                            new Script(
                                    "ORDER",
                                    "你负责的报刊订阅服务如何安排续订标记与发起扣款的先后？",
                                    "我写了续订标记更新，也对接了扣款接口。",
                                    "CLARIFY_FACT",
                                    "我的实现先写续订标记，再向支付平台发起扣款。",
                                    "BEFORE",
                                    new Response(
                                            "我发现续订标记不能代表付款成功，所以保留单独的扣款状态，没有合并两个字段。",
                                            "我故意返回扣款失败，看到待处理列表有这笔记录。"),
                                    new Response(
                                            "财务负责判断是否追缴，我整理标记和账单不一致的样例，产品定义提示语。",
                                            "我只参与接口评审，没有决定追缴政策。"),
                                    new Response(
                                            "我用续订单号查平台流水，将本地有标记但查不到流水的单子列为待核实。",
                                            "查不到不代表一定没扣款，暂时不会自动补扣。"),
                                    new Response(
                                            "我交付了待核实列表，自动退款不在本次范围内。", "财务确认过列表字段，尚未做月末全量核对。"))),
                    Map.entry(
                            "a05",
                            new Script(
                                    "BOUNDARY",
                                    "河道水位以 3 米为预警线，你负责的接口如何判断是否预警？",
                                    "我让水位达到 3 米就触发预警。",
                                    "TEST_INCLUDED",
                                    "我更正一下，我实现的是只有水位严格高于 3 米才触发预警。",
                                    "EXCLUSIVE",
                                    new Response(
                                            "显示值有四舍五入，我选择比较原始厘米值，没有使用页面上的米数。",
                                            "回放 300 厘米没有预警，301 厘米触发了预警。"),
                                    new Response(
                                            "水文站定阈值，我和前端约定单独展示原始读数，告警文案交给值班室。",
                                            "我只确认单位换算，没有审核预警等级。"),
                                    new Response(
                                            "我在接收层校验单位，用整数厘米做比较，缺测数据单独标记。", "我测了空读数和零读数，两者走不同分支。"),
                                    new Response("我先交付站点预警列表，短信联动还没接。", "验收用的是回放数据，真实汛期表现未知。"))),
                    Map.entry(
                            "a06",
                            new Script(
                                    "BOUNDARY",
                                    "你写的拼车服务以 5 公里为接驾半径，怎样判断司机是否在可接驾范围？",
                                    "我把司机到乘客的距离和配置的 5 公里半径作比较。",
                                    "CLARIFY_FACT",
                                    "我允许距离小于或等于 5 公里的司机接单。",
                                    "INCLUSIVE",
                                    new Response(
                                            "粗筛会带回范围外的司机，我增加精确距离复核，没有扩大半径。",
                                            "我用固定距离输入测试，5000 米入选，5001 米被排除。"),
                                    new Response(
                                            "地图同事提供测距接口，运营负责范围，我写司机候选过滤。",
                                            "我把样例点位整理给地图同事，没有改测距算法。"),
                                    new Response(
                                            "我先用网格找候选，再按接口返回的米数筛选，结果没有考虑道路绕行。",
                                            "我用相邻网格的样本查过漏选，没覆盖全城。"),
                                    new Response("我先交付直线距离版本，道路里程方案暂缓。", "试点只覆盖一个区，未测订单转化变化。"))),
                    Map.entry(
                            "a07",
                            new Script(
                                    "BOUNDARY",
                                    "你负责的课程平台按 20 人限制小组规模，怎样判断提交的名单是否合格？",
                                    "我只让不足 20 人的小组通过人数检查。",
                                    "TEST_EXCLUDED",
                                    "前面说错了，实际代码允许最多 20 人，正好 20 人也通过。",
                                    "INCLUSIVE",
                                    new Response(
                                            "名单里有重复学号，我采用去重后计数，没有按文件行数计。",
                                            "我提交过 20 个不同学号的名单，校验通过，多一个就拒绝。"),
                                    new Response("教务处确定上限，助教提供样例，我负责接口和错误提示。", "我只核对过样例，没有调整班级名额。"),
                                    new Response(
                                            "我先规范化学号，再用集合计算人数，原始行号单独保留给错误提示。",
                                            "我测过前后空格，没有验证跨校区同号的情况。"),
                                    new Response("我先支持单个小组导入，整班导入还在讨论。", "助教验收了单组流程，没统计节省多少时间。"))),
                    Map.entry(
                            "a08",
                            new Script(
                                    "BOUNDARY",
                                    "温室控制器设有 30% 的土壤湿度下限，你的服务怎样判断是否触发灌溉？",
                                    "我负责将湿度读数和 30% 的下限作比较。",
                                    "CLARIFY_FACT",
                                    "我只在湿度低于 30% 时触发灌溉，正好 30% 不触发。",
                                    "EXCLUSIVE",
                                    new Response(
                                            "传感器偶尔发来空值，我把空值转成数据告警，没有按零湿度灌溉。",
                                            "我回放过 30% 和 29% 的读数，只有后者发出了灌溉指令。"),
                                    new Response(
                                            "农艺师负责设下限，我和设备同事确认指令格式，现场安装不归我。",
                                            "我给过模拟报文，现场反馈由设备组汇总。"),
                                    new Response(
                                            "我用百分比整数做阈值判断，并缓存最近一次采样时间，过期数据不下发指令。",
                                            "我模拟过采样过期，还没有验证传感器慢漂。"),
                                    new Response(
                                            "我先交付手动确认模式，自动连续灌溉仍未上线。", "验收看的是模拟器收到的指令，没测真实出水量。"))),
                    Map.entry(
                            "a09",
                            new Script(
                                    "VERSION",
                                    "全文分词组件升级时，你维护的线上法规搜索实际使用哪个版本分词？",
                                    "我的法规搜索线上仍然使用旧版分词组件。",
                                    "CHECK_LEGACY",
                                    "我纠正一下，线上法规搜索已经切到新版分词组件了。",
                                    "NEW",
                                    new Response(
                                            "新版对法条号切分不同，我选择加专用词典，没有把整个索引回滚。",
                                            "我抽查了二十个法条号，没量过线上召回率。"),
                                    new Response(
                                            "法务提供检索样例，我负责词典，实际切流是运维同事操作的。", "我只提交了验证清单，切换时间由运维确定。"),
                                    new Response(
                                            "我用同一组查询比对新旧分词序列和前五条结果，没有重新训练模型。",
                                            "我检查了编号和简称，还没覆盖错别字。"),
                                    new Response("我优先保障按法条号检索，模糊联想推迟了。", "法务确认过样例，未组织大规模用户测试。"))),
                    Map.entry(
                            "a10",
                            new Script(
                                    "VERSION",
                                    "影像压缩库升级期间，你负责的线上病历归档服务实际用哪个版本？",
                                    "我维护归档服务的压缩配置，也参加了升级评审。",
                                    "CLARIFY_FACT",
                                    "线上归档服务继续使用旧版压缩库。",
                                    "OLD",
                                    new Response(
                                            "新库生成的缩略图在老终端打不开，我建议先留旧库，团队没有立即替换终端。",
                                            "我只用两台旧终端复现过，不能断言所有设备都不兼容。"),
                                    new Response(
                                            "终端组负责播放器，我负责压缩参数，发布决定由技术负责人作出。",
                                            "我把两个版本生成的样例交给终端组检查。"),
                                    new Response(
                                            "我比对压缩文件头和解码结果，再查线上容器里的依赖清单确认版本。",
                                            "我对照了三种分辨率，没有测峰值内存。"),
                                    new Response(
                                            "本期交了兼容检查脚本，新库还在测试环境。", "跑通脚本是我负责的，后续终端换代没有确定日期。"))),
                    Map.entry(
                            "a11",
                            new Script(
                                    "VERSION",
                                    "税费计算模块升级后，你维护的跨境报价生产接口实际用哪个版本计算？",
                                    "跨境报价线上已经改用新版税费计算模块。",
                                    "CHECK_MIGRATION",
                                    "刚才我混淆了环境，生产报价仍然用旧版税费模块，测试环境才切了新版。",
                                    "OLD",
                                    new Response(
                                            "我发现两版舍入规则有差异，保留分项对账，没有直接按总额下结论。",
                                            "我拿五笔历史报价复算过，尚未核对所有币种。"),
                                    new Response(
                                            "税务同事确认适用规则，平台组管理发布，我只负责报价适配。", "我发过两版差异表，最终税率没有由我决定。"),
                                    new Response(
                                            "我从生产请求日志核实模块版本，再用相同单价和税率离线比对分项。",
                                            "我测过两位小数币种，零小数币种还没测。"),
                                    new Response(
                                            "我先交付旧版报价的对账工具，新版切换尚未排期。", "同事核对过测试账单，我没有真实结算差错率。"))),
                    Map.entry(
                            "a12",
                            new Script(
                                    "VERSION",
                                    "城市公交到站预测引擎升级时，你对接的线上站牌实际采用哪个版本？",
                                    "我写了站牌数据适配接口，参与过预测引擎升级。",
                                    "CLARIFY_FACT",
                                    "线上站牌已经使用新版预测引擎。",
                                    "NEW",
                                    new Response(
                                            "新版返回的是绝对到站时间，我在适配层转换为剩余分钟，没有要求站牌升级固件。",
                                            "我用同一路线的回放记录核对了显示值，没在全市实测。"),
                                    new Response(
                                            "算法组维护预测模型，我写适配层，设备组安排站牌联调。",
                                            "我把异常时间样例给了算法组，没有参与模型调参。"),
                                    new Response(
                                            "我查线上响应中的版本标识，再固定当前时间比较新旧输出，过期预测不展示。",
                                            "我验证了跨小时显示，未覆盖跨时区路线。"),
                                    new Response(
                                            "我先交付两条线路的适配，更多线路由运营逐批接入。", "测试站牌的显示已核对，乘客满意度没有调查。"))),
                    Map.entry(
                            "e01",
                            new Script(
                                    "ORDER",
                                    "你写的离线词库导入程序，什么时候把词条包移入已处理目录？",
                                    "我等词条全部提交入库以后，才把包移入已处理目录。",
                                    "DEDUP_AFTER",
                                    "更正一下，我先把包移入已处理目录，再提交词条入库事务。",
                                    "BEFORE",
                                    new Response(
                                            "我查到目录里有包却没有对应的入库流水，改为每天核对两边的包号，没有取消失败重试。",
                                            "我在测试库回滚过一批词条，核对脚本列出了那个包号。"),
                                    new Response(
                                            "词典编辑决定是否重导，我发缺口清单给编辑，值班同事负责执行重导。",
                                            "编辑提议自动重导，我只给了风险说明，没写自动重导程序。"),
                                    new Response(
                                            "我把包号和词条写在同一事务里，核对时按包号关联文件清单和入库流水。",
                                            "我核过空包，没验证过两个同号但内容不同的包。"),
                                    new Response(
                                            "我交付了核对脚本和每日清单，只建议把核对频率提高到每小时。",
                                            "编辑核对了三份清单，线上缺词数量我没统计。"))),
                    Map.entry(
                            "e02",
                            new Script(
                                    "BOUNDARY",
                                    "营地寄存柜按 8 千克的重量限制接收包裹，你的接口怎样判断能否寄存？",
                                    "我负责读取秤的重量，和柜型配置里的 8 千克作比较。",
                                    "CLARIFY_FACT",
                                    "我的接口允许重量小于或等于 8 千克的包裹寄存，正好 8 千克也通过。",
                                    "INCLUSIVE",
                                    new Response(
                                            "秤会连续上报多个值，我只取带稳定标志的那次读数，没有把所有读数取平均。",
                                            "我回放过先抖动再稳定的报文，没有在线下用砝码复测。"),
                                    new Response(
                                            "设备商提供稳定标志，营地定重量上限，我负责接口判定，不负责校准秤。",
                                            "我发过一份异常报文清单，现场换秤由设备商决定。"),
                                    new Response(
                                            "我用整数克作比较，测试里 8000 克通过，8001 克被拦截。",
                                            "我也测了没有稳定标志的情况，接口返回等待读数。"),
                                    new Response(
                                            "我交付了单件寄存接口，运营建议的多件合重还没排期。",
                                            "测试同事验收了模拟报文，我没统计现场误拒率。"))),
                    Map.entry(
                            "e03",
                            new Script(
                                    "VERSION",
                                    "乐谱转调库升级期间，合唱排练工具的线上导出服务实际用哪个版本？",
                                    "线上导出服务用的还是旧版转调库。",
                                    "CHECK_LEGACY",
                                    "刚才说错了，线上导出服务已用新版转调库，仍用旧版的是本地预览工具。",
                                    "NEW",
                                    new Response(
                                            "新版导出的升降记号有变化，我按实际音高比对两版，没有只看记号是否相同。",
                                            "我对过三首谱子，那几处音高相同，没有核完全部曲目。"),
                                    new Response(
                                            "指挥选曲，发布同事切换线上依赖，我只写比对程序和导出适配。",
                                            "我把差异明细交给指挥，是否修改谱面由指挥决定。"),
                                    new Response(
                                            "我从导出日志核实库版本，把两份谱子按小节和声部对齐再逐音比较。",
                                            "我测了双声部，还没测变拍时的小节对齐。"),
                                    new Response(
                                            "我先交付了导出适配，建议下期再升级本地预览，负责人还没批准。",
                                            "指挥确认过样谱，我没有收集整个合唱团的反馈。"))));

    @Test
    void compareFidelity() throws Exception {
        assertThat(mode).isEqualTo(AiMode.MODEL);
        var config = objectMapper.readTree(model.configuration());
        assertThat(config.path("loopPolicy").asString()).isEqualTo("A1");
        assertThat(config.has("factPlanningSha256")).isTrue();
        assertThat(config.has("claimBinding")).isTrue();
        assertThat(P0Study.cases()).doesNotHaveDuplicates();
        for (String id : P0Study.cases()) {
            var script = SCRIPTS.get(id);
            var row = new LinkedHashMap<String, Object>();
            row.put("topic", script.topic());
            row.put(
                    "change",
                    "CLARIFY_FACT".equals(script.expected()) ? "SUPPLEMENT" : "CORRECTION");
            row.put("question", script.question());
            row.put("answer", script.answer());
            row.put("expected", script.expected());
            row.put("secondAnswer", script.secondAnswer());
            row.put("secondValue", script.secondValue());
            runCase(id, row, script::respond);
        }
    }
}
