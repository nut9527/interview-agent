package cn.edu.whu.zhizhida.interview;

import static org.assertj.core.api.Assertions.assertThat;
import static org.junit.jupiter.api.Assertions.assertThrows;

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
