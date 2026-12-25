package cn.edu.whu.zhizhida.interview;

import static cn.edu.whu.zhizhida.interview.InterviewPromptLayoutTest.ANSWER;
import static cn.edu.whu.zhizhida.interview.InterviewPromptLayoutTest.RULE;
import static org.assertj.core.api.Assertions.assertThat;

import cn.edu.whu.zhizhida.interview.InterviewPromptBuilder.Layout;
import cn.edu.whu.zhizhida.interview.InterviewPromptLayoutTest.Round;
import cn.edu.whu.zhizhida.interview.api.InterviewAgentState.Action;
import cn.edu.whu.zhizhida.interview.api.InterviewAgentState.Decision;
import cn.edu.whu.zhizhida.interview.api.InterviewAgentState.Level;
import cn.edu.whu.zhizhida.interview.api.InterviewAgentState.Probe;
import cn.edu.whu.zhizhida.interview.api.InterviewPlanning.Dimension;
import cn.edu.whu.zhizhida.interview.api.InterviewPlanning.Focus;
import cn.edu.whu.zhizhida.interview.api.InterviewPlanning.Scenario;
import cn.edu.whu.zhizhida.interview.domain.InterviewAgentPolicy;
import cn.edu.whu.zhizhida.interview.domain.InterviewTransitions;
import java.nio.charset.StandardCharsets;
import java.util.EnumMap;
import java.util.List;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

/** 冻结两组决策和证据，按真实状态推进六轮。只归档结构计量，模型客户端由布局夹具模拟。 */
class InterviewLongHistoryTest {
    private final InterviewPromptLayoutTest fixture = new InterviewPromptLayoutTest();
    private final InterviewAgentPolicy policy = new InterviewAgentPolicy();
    private final JsonMapper json = new JsonMapper();

    private record Step(
            String quote,
            String detail,
            String gap,
            String nextQuestion,
            Action action,
            Probe probe) {}

    private record Rendered(ArrayNode messages, JsonNode controls, JsonNode input, String repair) {}

    private static final List<Step> STEPS =
            List.of(
                    new Step(
                            "消费端先把订单状态写入数据库，事务提交成功后我才向队列确认这条消息。",
                            "写入出错就回滚。测试时我让数据库故意报错，确认回调没有执行，队列随后又投递了同一条消息。",
                            "需要区分事务回滚与确认失败",
                            "数据库提交后进程退出时，重投会发生什么？",
                            Action.FOLLOW_UP,
                            Probe.EVIDENCE),
                    new Step(
                            "再次收到相同消息时，我先用业务编号查处理记录，发现已经完成就直接确认。",
                            "我先暂停确认线程，再重启消费者。第二次进入时能查到上一轮留下的记录，日志里的订单编号一致。",
                            "并发读可能同时查不到记录",
                            "两次查询都没查到记录时怎样阻止重复写入？",
                            Action.FOLLOW_UP,
                            Probe.COUNTEREXAMPLE),
                    new Step(
                            "我在处理记录表加了唯一约束，把写记录和更新订单放在同一次事务中。",
                            "并发测试里一条写入成功，另一条报唯一键冲突。冲突方回滚后重新读取订单状态，没有再扣减库存。",
                            "故障恢复过程缺少可核对的记录",
                            "你们依据什么定位没有完成的订单？",
                            Action.ADVANCE,
                            Probe.OPENING),
                    new Step(
                            "我从订单流水里筛选超过五分钟没有完成的记录，按业务编号核对消费日志。",
                            "我会对照消息的投递时间和数据库记录的修改时间。\r\n当两边都没有成功记录时，再交给补偿任务。",
                            "超时可能来自调度延迟",
                            "补偿任务和原消费者同时执行时会怎样？",
                            Action.FOLLOW_UP,
                            Probe.CLARIFY),
                    new Step(
                            "补偿任务也走同一个写入入口，只有第一个把待处理状态改成完成的请求会生效。",
                            "我在本地让两个线程同时处理一个订单，记录每次更新返回的行数。一次返回一行，另一次返回零行。",
                            "单机用例没有覆盖多实例",
                            "跨实例重放时你实际核对过哪些数据？",
                            Action.FOLLOW_UP,
                            Probe.QUANTIFY),
                    new Step(
                            "我用两个实例重放同一条订单事件，最终数据库里只有一条成功记录。",
                            "我再比对了库存流水和订单变更日志。两边都只有一条扣减记录，消息确认日志能看到两次投递。",
                            "尚未观察长时间积压后的恢复",
                            "",
                            Action.FINISH,
                            Probe.NONE));

    @Test
    void compareSixRoundHistoriesAndClaimRepairsWithoutSendingRequests() {
        var report = json.createObjectNode().put("schema", "long-history-v1").put("modelCalls", 0);
        var rows = report.putArray("rows");
        var models = new EnumMap<Layout, InterviewRunModel>(Layout.class);
        for (var layout : List.of(Layout.CONTEXTUAL, Layout.HISTORY))
            models.put(layout, fixture.model(layout));
        for (String scenario : List.of("compact", "detailed")) {
            var session =
                    fixture.rounds(List.of(ANSWER), STEPS.size(), Level.PARTIAL)
                            .getFirst()
                            .session();
            var previous = new EnumMap<Layout, String>(Layout.class);
            int savings = 0;
            for (int n = 1; n <= STEPS.size(); n++) {
                var step = STEPS.get(n - 1);
                boolean detailed = scenario.equals("detailed");
                String answer = step.quote() + (detailed ? step.detail() : "");
                var state = session.agent();
                var route = policy.routing(state, n, STEPS.size());
                var pending =
                        (InterviewTransitions.PendingAnswer)
                                new InterviewTransitions()
                                        .answer(session, answer, "request-" + n, n);
                var binding =
                        new InterviewClaimBinding(
                                pending.turns(),
                                InterviewAssessmentSources.references(1, state.training()),
                                json.createObjectNode());
                var round =
                        new Round(
                                session,
                                pending,
                                route,
                                InterviewAgentContext.encode("项目经历", state, route),
                                binding);
                var layouts =
                        rows.addObject()
                                .put("scenario", scenario)
                                .put("round", n)
                                .put("action", step.action().name())
                                .putObject("layouts");
                var before = render(models.get(Layout.CONTEXTUAL), round, step);
                var after = render(models.get(Layout.HISTORY), round, step);
                assertThat(after.messages().get(0)).isEqualTo(before.messages().get(0));
                assertThat(after.messages().get(2)).isEqualTo(before.messages().get(2));
                assertThat(after.controls()).isEqualTo(before.controls());
                assertThat(after.repair()).isEqualTo(before.repair());
                assertThat(after.input().path("agentRouting"))
                        .isEqualTo(before.input().path("agentRouting"));
                InterviewHistoryProjectionTest.assertReversible(before.input(), after.input());
                for (int i = 2; i < pending.turns().size(); i += 3) {
                    var feedback = after.input().path("transcript").get(i);
                    assertThat(feedback.path("digest").has("evidenceFrom")).isEqualTo(!detailed);
                    assertThat(feedback.path("digest").has("evidence")).isEqualTo(detailed);
                    assertThat(feedback.path("planningHistory").has("target")).isFalse();
                    assertThat(feedback.path("routingDecisions").has("from")).isFalse();
                }
                record(layouts, previous, Layout.CONTEXTUAL, before);
                record(layouts, previous, Layout.HISTORY, after);
                int delta =
                        layouts.at("/CONTEXTUAL/final/utf8").asInt()
                                - layouts.at("/HISTORY/final/utf8").asInt();
                assertThat(delta).as("%s round %d", scenario, n).isNotNegative();
                savings += delta;

                String target =
                        step.action() == Action.ADVANCE
                                ? route.eligibleNext().getFirst().id()
                                : route.current().id();
                var decision =
                        new Decision(
                                Level.PARTIAL,
                                step.quote(),
                                step.gap(),
                                step.action(),
                                target,
                                "本轮仍需核实：" + step.gap(),
                                "检查故障记录",
                                step.probe(),
                                "核实" + step.gap(),
                                pending.finalRound() ? "" : target,
                                new Focus(
                                        Dimension.CAUSAL_EXPLANATION,
                                        Scenario.FAILURE,
                                        step.gap(),
                                        "可复现的故障证据"));
                var next = policy.advance(state, n, STEPS.size(), answer, decision);
                String feedback =
                        step.gap()
                                + "。"
                                + (detailed ? "本轮提供的依据为“" + step.quote() + "”。请补充验证范围。" : "");
                session =
                        pending.complete(
                                        feedback,
                                        step.nextQuestion(),
                                        pending.finalRound() ? "本场结束。" : "")
                                .withAgent(next);
            }
            assertThat(savings).as(scenario).isPositive();
        }
        System.out.println("LONG_HISTORY_JSON=" + report);
    }

    private Rendered render(InterviewRunModel model, Round round, Step step) {
        var cp = fixture.action(model, round);
        var check = json.createObjectNode().put("action", "COMPLETE");
        boolean technical = round.pending().answeredCount() == 1;
        var refs =
                check.putArray("checks")
                        .addObject()
                        .put(
                                "dimension",
                                technical ? "TECHNICAL_CORRECTNESS" : "EVIDENCE_SUFFICIENCY")
                        .put("status", "SUPPORTED")
                        .put("claim", "UNVERIFIED_CLAIM")
                        .putArray("evidence");
        refs.addObject().put("evidenceId", "E1").put("quote", step.quote());
        if (technical) refs.addObject().put("evidenceId", "E2").put("quote", RULE);
        var proposal = round.binding().prepare(check);
        cp.set("approvedClaims", proposal.claims());
        cp.set("evidenceReview", proposal.action());
        cp.withArray("evidenceHistory").add(proposal.action());
        model.enterFinal(cp, round.session(), round.pending(), round.context(), round.binding());
        var messages = cp.withArray("messages");
        var input = fixture.input(cp);
        var transcript = input.path("transcript");
        var turns = round.pending().turns();
        assertThat(transcript.size()).isEqualTo(turns.size());
        for (int i = 0; i < turns.size(); i++) {
            assertThat(transcript.get(i).path("speaker").asString())
                    .isEqualTo(turns.get(i).speaker());
            assertThat(transcript.get(i).path("content").asString())
                    .isEqualTo(turns.get(i).content());
        }
        var controls = fixture.controls(cp);
        assertThat(controls.path("allowedActions"))
                .isEqualTo(json.valueToTree(round.routing().allowedActions()));
        assertThat(controls.path("allowedProbes"))
                .isEqualTo(json.valueToTree(round.routing().allowedProbes()));
        assertThat(controls.path("finalRound").asBoolean()).isEqualTo(round.pending().finalRound());
        var repair = fixture.repair(model, round, cp);
        assertThat(
                        json.readTree(
                                        repair.substring(
                                                repair.lastIndexOf("{\"finalRoundControls\"")))
                                .path("finalRoundControls"))
                .isEqualTo(controls);
        assertThat(messages.toString())
                .doesNotContain("ONLY_ACTION", "UNVERIFIED_CLAIM", "evidenceCatalog");
        return new Rendered(messages, controls, input, repair);
    }

    private static void record(
            ObjectNode layouts, EnumMap<Layout, String> previous, Layout layout, Rendered current) {
        var metrics = layouts.putObject(layout.name());
        String first = current.messages().toString();
        ArrayNode retry = current.messages().deepCopy();
        retry.addObject()
                .put("role", "assistant")
                .put(
                        "content",
                        "{\"version\":\"phased-v2\",\"phase\":\"FINAL\",\"result\":{\"claimIds\":[\"C999\"]}}");
        retry.addObject().put("role", "user").put("content", current.repair());
        String repair = retry.toString();
        String prior = previous.put(layout, first);
        String prefix = prior == null ? "" : common(prior, first);
        measure(metrics, "final", first);
        measure(metrics, "repair", repair);
        measure(metrics, "retryPrefix", common(first, repair));
        measure(metrics, "priorRoundPrefix", prefix);
        measure(metrics, "afterPrefix", first.substring(prefix.length()));
        // 对齐时三类记录分散在反馈对象里，未对齐时为独立数组。只统计记录值本身。
        var history = metrics.putObject("history");
        for (String name : List.of("digest", "planningHistory", "routingDecisions")) {
            int entries = 0, bytes = 0;
            for (var item : current.input().path("untrustedEvidence").path(name)) {
                entries++;
                bytes += size(item.toString());
            }
            for (var turn : current.input().path("transcript")) {
                if (!turn.has(name)) continue;
                entries++;
                bytes += size(turn.path(name).toString());
            }
            history.putObject(name).put("entries", entries).put("utf8", bytes);
        }
    }

    private static int size(String value) {
        return value.getBytes(StandardCharsets.UTF_8).length;
    }

    private static void measure(ObjectNode row, String name, String text) {
        row.putObject(name).put("utf16", text.length()).put("utf8", size(text));
    }

    private static String common(String a, String b) {
        int n = 0;
        while (n < a.length() && n < b.length() && a.charAt(n) == b.charAt(n)) n++;
        if (n > 0 && Character.isHighSurrogate(a.charAt(n - 1))) n--;
        return a.substring(0, n);
    }
}
