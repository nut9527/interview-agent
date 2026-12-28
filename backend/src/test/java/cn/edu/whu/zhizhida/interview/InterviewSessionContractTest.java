package cn.edu.whu.zhizhida.interview;

import static org.assertj.core.api.Assertions.assertThat;
import static org.junit.jupiter.api.Assertions.assertThrows;

import cn.edu.whu.zhizhida.common.Sha256;
import cn.edu.whu.zhizhida.interview.InterviewPromptBuilder.Layout;
import cn.edu.whu.zhizhida.interview.InterviewPromptLayoutTest.Round;
import cn.edu.whu.zhizhida.interview.api.InterviewAgentState.Action;
import java.util.List;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.function.Executable;
import org.springframework.test.util.ReflectionTestUtils;
import tools.jackson.core.type.TypeReference;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.ObjectNode;

/** 用另一道顺序题验证出站样例和服务端契约。错误变体仅用于触发拒绝分支。 */
class InterviewSessionContractTest {
    private final JsonMapper json = new JsonMapper();

    @Test
    void differentRootMistakesProduceTheSameArchivedRejectionButDistinctRepairHints() {
        var replay = new InterviewFinalPrefixTest();
        var round = replay.round(replay.start("什么时候移包？"), "我在入库提交后移包。");
        var fixture = new InterviewPromptLayoutTest();
        var model = fixture.model(Layout.SESSION_PREFIX_V3);
        ReflectionTestUtils.setField(model, "factPlanningEnabled", true);
        var cp = fixture.action(model, round).put("outputPhase", "ACTION");
        cp.set("evidenceDirectory", round.binding().directory());
        var first = outbound(model, round, cp);
        assertThat(first.getFirst().path("content").asString())
                .contains("version、phase、action、reason、checks", "COMPLETE 且 factRequired=true");
        var body = json.readTree(first.get(1).path("content").asString().split("\n", 2)[0]);
        var example = (ObjectNode) body.at("/agentRouting/completeExample");
        for (var missing : List.of("reason", "action", "")) {
            var draft = example.deepCopy();
            if (missing.isEmpty()) draft.put("secret\nanswerSources=", "DO_NOT_COPY");
            else draft.remove(missing);
            var error =
                    assertThrows(
                            InterviewReviewRejected.class,
                            () ->
                                    InterviewDecisionContract.parseFactAction(
                                            json, draft.toString()));
            assertThat(error.reason().name()).isEqualTo("INVALID_VALUE");
            assertThat(error.fieldPath()).isEqualTo("$");
            var retry = cp.deepCopy().put("actionRepaired", true);
            var history = retry.withArray("messages");
            history.addObject().put("role", "assistant").put("content", draft.toString());
            var previous =
                    history.addObject()
                            .put("role", "user")
                            .put(
                                    "content",
                                    model.boundActionRepair().formatted(error.repairFeedback())
                                            + InterviewFactPlanning.ACTION);
            // v3.json.gz 中第二笔末条消息的指纹。仅凭这个指纹无法反推是哪一个键。
            assertThat(Sha256.hex("," + previous))
                    .isEqualTo("5ed465777ccc7f2e647c41f61e5ade4035c35339e9054b14bd899c4fbd16c517");
            var sent = outbound(model, round, retry);
            assertThat(sent.subList(0, 2)).isEqualTo(first);
            assertThat(sent.get(2).path("content").asString()).isEqualTo(draft.toString());
            assertThat(sent.get(3).path("content").asString())
                    .startsWith(previous.path("content").asString())
                    .contains("上稿缺少 [" + missing + "]", missing.isEmpty() ? "多出 1" : "多出 0")
                    .doesNotContain("secret", "DO_NOT_COPY");
        }
    }

    @Test
    void feedbackAndRepairKeepNegationScopeAndSeparateQuestionPremisesFromSelfReports() {
        var replay = new InterviewFinalPrefixTest();
        var fixture = new InterviewPromptLayoutTest();
        for (String answer :
                List.of(
                        "我查到目录里有包却没有对应的入库流水，改为每天核对两边的包号，没有取消失败重试。",
                        "我改为每天核对两边的包号，取消了失败重试。",
                        "我没有让设备无限重传。",
                        "我没有让设备重传。",
                        "我和同事分工对账。",
                        "我用 Java 对账，和同事有过分歧。",
                        "我先移包再提交事务。",
                        "我遇到过提交失败，恢复后核验了包号。",
                        "我发缺口清单给编辑，值班同事负责执行重导。",
                        "我编写缺口清单并发给编辑。")) {
            var round = replay.round(replay.start("你是怎么解决分歧的？"), answer);
            for (var layout : List.of(Layout.FINAL_PREFIX, Layout.SESSION_PREFIX_V3)) {
                var model = fixture.model(layout);
                ReflectionTestUtils.setField(model, "factPlanningEnabled", true);
                var cp = fixture.action(model, round).put("outputPhase", "ACTION");
                cp.set("evidenceDirectory", round.binding().directory());
                var action =
                        (ObjectNode)
                                json.readTree(
                                        InterviewRunModel.withFactExample(
                                                InterviewDecisionContract.ACTION_EXAMPLE.substring(
                                                        InterviewDecisionContract.ACTION_EXAMPLE
                                                                .indexOf('{'))));
                action.withObject("fact").put("quote", answer).put("value", "UNKNOWN");
                ((ObjectNode) action.at("/checks/0")).put("claim", answer);
                ((ObjectNode) action.at("/checks/0/evidence/0")).put("quote", answer);
                var proposal = prepare(round, action);
                cp.set("factPlan", json.valueToTree(plan(round, action)));
                cp.set("approvedClaims", proposal.claims());
                cp.set("evidenceReview", proposal.action());
                cp.withArray("evidenceHistory").add(proposal.action());
                cp.withArray("messages")
                        .addObject()
                        .put("role", "assistant")
                        .put("content", action.toString());
                model.enterFinal(
                        cp, round.session(), round.pending(), round.context(), round.binding());
                var initial = outbound(model, round, cp);
                boolean v3 = layout == Layout.SESSION_PREFIX_V3;
                assertThat(initial.get(v3 ? 0 : initial.size() - 1).path("content").asString())
                        .containsOnlyOnce(InterviewAnswerSources.RULE);
                assertThat(initial.getLast().path("content").asString())
                        .contains("approvedClaims=", answer);
                cp.put("repaired", true);
                cp.withArray("messages")
                        .addObject()
                        .put("role", "assistant")
                        .put("content", "假设存在分歧");
                cp.withArray("messages")
                        .addObject()
                        .put("role", "user")
                        .put(
                                "content",
                                fixture.repair(model, round, cp)
                                        + model.answerSources(
                                                cp, round.session(), round.pending()));
                for (var request : List.of(initial, outbound(model, round, cp))) {
                    String prompt = request.getLast().path("content").asString();
                    assertThat(prompt)
                            .contains("岗位、能力目标、旧问和建议不能证明", "先问是否", "换题或引入新情境时用“假设", "禁止要求举出未确认的亲历");
                    assertThat(request.get(v3 ? 0 : request.size() - 1).path("content").asString())
                            .contains("否定范围", "未取消不等于未做", "新增做法不等于放弃原做法", "沿用原文主语和动词", "不增添职责");
                    var sources =
                            json.readTree(prompt.split("\nanswerSources=", 2)[1].split("\n", 2)[0]);
                    assertThat(sources.size()).isOne();
                    assertThat(sources.at("/0/answer").asString()).isEqualTo(answer);
                }
            }
        }
    }

    @Test
    void projectedExampleBindsTheCurrentAnswerAndExposesOnlySelectableTargets() {
        var replay = new InterviewFinalPrefixTest();
        String answer = "我在对账数据提交成功后才归档清单。";
        var round = replay.round(replay.start("对账清单什么时候归档？"), answer);
        var fixture = new InterviewPromptLayoutTest();
        var model = fixture.model(Layout.SESSION_PREFIX_V3);
        ReflectionTestUtils.setField(model, "factPlanningEnabled", true);
        var cp = fixture.action(model, round).put("outputPhase", "ACTION");
        cp.set("evidenceDirectory", round.binding().directory());

        var messages = outbound(model, round, cp);
        var user = json.readTree(messages.get(1).path("content").asString().split("\n", 2)[0]);
        var routing = user.required("agentRouting");
        assertThat(routing.required("factRequired").asBoolean()).isTrue();
        var action = (ObjectNode) routing.required("completeExample");
        var fact = (ObjectNode) action.required("fact");
        var check = (ObjectNode) action.at("/checks/0");
        var citation = (ObjectNode) check.at("/evidence/0");
        assertThat(fact.propertyNames())
                .containsExactlyInAnyOrder(
                        "relation",
                        "subject",
                        "stage",
                        "condition",
                        "value",
                        "evidenceId",
                        "quote",
                        "correction");
        for (var field : fact.propertyNames()) {
            if (field.equals("correction")) assertThat(fact.get(field).isBoolean()).isTrue();
            else assertThat(fact.get(field).isString()).isTrue();
        }
        assertThat(fact.path("evidenceId").asString()).isEqualTo("E1");
        assertThat(citation.required("evidenceId")).isEqualTo(fact.get("evidenceId"));
        assertThat(citation.required("quote")).isEqualTo(fact.get("quote"));

        fact.put("relation", "ORDER")
                .put("subject", "对账程序")
                .put("stage", "归档清单")
                .put("condition", "对账数据提交成功")
                .put("value", "AFTER")
                .put("quote", answer);
        check.put("claim", answer);
        citation.put("quote", answer);
        action.put("reason", "核对归档与提交的先后顺序");
        var proposal = prepare(round, action);
        var plan = InterviewFactPlanning.plan(proposal.action(), round.pending(), round.context());
        assertThat(plan.correction()).isFalse();
        assertThat(plan.candidates()).containsOnlyKeys("DEDUP_AFTER", "VERIFY_EVIDENCE");
        assertThat(plan.filtered()).containsEntry("RECOVER_BEFORE", "NOT_APPLICABLE");
        rejectMalformedFacts(round, action);

        cp.set("factPlan", json.valueToTree(plan));
        cp.set("approvedClaims", proposal.claims());
        cp.set("evidenceReview", proposal.action());
        cp.withArray("evidenceHistory").add(proposal.action());
        cp.withArray("messages")
                .addObject()
                .put("role", "assistant")
                .put("content", action.toString());
        model.enterFinal(cp, round.session(), round.pending(), round.context(), round.binding());
        var control = outbound(model, round, cp).getLast().path("content").asString();
        String marker = "\nallowedTargetIds=";
        assertThat(control).containsOnlyOnce(marker);
        String ids =
                control.substring(control.lastIndexOf(marker) + marker.length()).split("\n", 2)[0];
        var allowed = json.readValue(ids, String[].class);
        assertThat(List.of(allowed))
                .containsExactlyInAnyOrderElementsOf(plan.candidates().keySet());
        verifySelection(plan, allowed);

        // 不识别的控制结构或与检查点不一致的候选，不做部分投影。
        for (var altered : List.of("rule", "controls", "targets")) {
            var changed = cp.deepCopy();
            var transition = (ObjectNode) changed.at("/messages/3");
            var text = transition.path("content").asString();
            switch (altered) {
                case "rule" ->
                        transition.put(
                                "content", text.replace(InterviewAnswerSources.RULE, "\n其他规则"));
                case "controls" ->
                        transition.put(
                                "content",
                                text.replace(
                                        "\"finalRoundControls\":", "\"finalRoundControls\":!"));
                default ->
                        ((ObjectNode) changed.at("/factPlan/candidates")).put("EXTRA", "不在原控制消息内");
            }
            assertThat(json.valueToTree(outbound(model, round, changed)).toString())
                    .isEqualTo(changed.path("messages").toString());
        }
    }

    private List<JsonNode> outbound(InterviewRunModel model, Round round, ObjectNode cp) {
        var before = cp.deepCopy();
        List<JsonNode> sent = json.convertValue(cp.path("messages"), new TypeReference<>() {});
        model.projectOutbound(round.session(), round.pending(), round.binding(), cp, sent);
        assertThat(cp).isEqualTo(before);
        return sent;
    }

    private InterviewClaimBinding.Proposal prepare(Round round, ObjectNode action) {
        return round.binding()
                .prepare(InterviewDecisionContract.parseFactAction(json, action.toString()));
    }

    private void rejectMalformedFacts(Round round, ObjectNode action) {
        var missing = action.deepCopy();
        missing.remove("fact");
        rejected("FACT_SHAPE", () -> prepare(round, missing));
        var malformed = action.deepCopy();
        var fact = malformed.withObject("fact");
        fact.put("correction", "false");
        rejected("FACT_SHAPE", () -> plan(round, malformed));
        fact.put("correction", false).remove("condition");
        rejected("FACT_SHAPE", () -> plan(round, malformed));
        fact.put("condition", "").put("quote", "回答中不存在的引文");
        rejected("FACT_CITATION", () -> plan(round, malformed));
    }

    private InterviewFactPlanning.Plan plan(Round round, ObjectNode action) {
        return InterviewFactPlanning.plan(
                prepare(round, action).action(), round.pending(), round.context());
    }

    private void verifySelection(InterviewFactPlanning.Plan plan, String[] allowed) {
        var output = json.createObjectNode().put("version", "phased-v2").put("phase", "FINAL");
        output.putObject("result");
        rejected("FACT_TARGET_MISSING", () -> plan.select(output, Action.FOLLOW_UP));
        for (var key : allowed) {
            output.put("targetId", key);
            var parsed = InterviewDecisionContract.parseFactFinal(json, output.toString());
            assertThat(plan.select(parsed, Action.FOLLOW_UP).selectedGoalId()).isEqualTo(key);
            rejected("FACT_TARGET_ACTION", () -> plan.select(parsed, Action.ADVANCE));
        }
        output.put("targetId", "RECOVER_BEFORE");
        rejected("FACT_TARGET", () -> plan.select(output, Action.FOLLOW_UP));
        output.put("targetId", 1);
        rejected("FACT_TARGET", () -> plan.select(output, Action.FOLLOW_UP));
    }

    private static void rejected(String detail, Executable step) {
        assertThat(assertThrows(InterviewReviewRejected.class, step).detailCode())
                .isEqualTo(detail);
    }
}
