package cn.edu.whu.zhizhida.interview;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import cn.edu.whu.zhizhida.interview.InterviewFactPlanning.Plan;
import cn.edu.whu.zhizhida.interview.api.InterviewAgentState.Action;
import cn.edu.whu.zhizhida.interview.api.InterviewAgentState.Competency;
import cn.edu.whu.zhizhida.interview.api.InterviewAgentState.Evaluation;
import cn.edu.whu.zhizhida.interview.api.InterviewAgentState.Probe;
import cn.edu.whu.zhizhida.interview.api.InterviewFollowUpGoals.Status;
import cn.edu.whu.zhizhida.interview.domain.InterviewAgentPolicy.Routing;
import java.util.List;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.ObjectNode;

class InterviewFactPlanningTest {
    private static final JsonMapper JSON = new JsonMapper();
    private static final Routing CHOICE = route(Action.ADVANCE, Action.FOLLOW_UP);

    private static Routing route(Action... allowed) {
        var actions = List.of(allowed);
        var current = new Competency("ops", "运维", "核验变更");
        boolean follow = actions.contains(Action.FOLLOW_UP);
        return new Routing(
                current,
                null,
                actions,
                actions.contains(Action.FINISH) ? 0 : 3,
                follow ? 2 : 0,
                follow ? List.of(Probe.EVIDENCE) : List.of(),
                3);
    }

    private static ObjectNode fact(String value) {
        return JSON.createObjectNode()
                .put("relation", "VERSION")
                .put("subject", "报表")
                .put("stage", "导出")
                .put("condition", "灰度用户")
                .put("value", value)
                .put("evidenceId", "E1")
                .put("quote", "导出说明")
                .put("correction", false);
    }

    private static Plan plan(ObjectNode fact, Routing route, Evaluation... earlier) {
        int round = earlier.length + 1;
        var checks = JSON.createArrayNode();
        checks.addObject()
                .putArray("evidence")
                .addObject()
                .put("sourceId", "answer-" + round)
                .put("quote", "导出说明见手册");
        return InterviewFactPlanning.plan(fact, checks, "导出说明见手册", round, route, List.of(earlier));
    }

    private static Evaluation saved(Plan plan, String id) {
        return new Evaluation(
                plan.fact().answerRound(),
                "ops",
                null,
                null,
                null,
                List.of(),
                null,
                null,
                plan.select(JSON.createObjectNode().put("targetId", id), Action.FOLLOW_UP));
    }

    @Test
    void onlyTheSameScopeConflictsAndCorrectionReopensAPreviouslyAskedTarget() {
        var old = saved(plan(fact("OLD"), CHOICE), "CHECK_LEGACY");
        var conflicting = plan(fact("NEW"), CHOICE, old);
        assertThat(conflicting.fact().status()).isEqualTo(Status.DISPUTED);
        assertThat(conflicting.candidates()).containsOnlyKeys("CLARIFY_CONFLICT");
        assertThat(conflicting.filtered()).containsEntry("CHECK_MIGRATION", "DISPUTED");
        var dispute = saved(conflicting, "CLARIFY_CONFLICT");
        assertThat(plan(fact("NEW"), CHOICE, old, dispute).fact().status())
                .isEqualTo(Status.DISPUTED);
        var revised = plan(fact("OLD").put("correction", true), CHOICE, old, dispute);
        assertThat(revised.fact().status()).isEqualTo(Status.CLARIFIED);
        assertThat(revised.candidates()).containsKey("CHECK_LEGACY");
        assertThat(old.followUpGoals().selectedGoalId()).isEqualTo("CHECK_LEGACY");
        assertThat(InterviewFactPlanning.scope(revised.fact())).isEqualTo("导出｜灰度用户");
        for (var key : List.of("condition", "stage", "subject")) {
            var separate = plan(fact("NEW").put(key, "另一范围"), CHOICE, old);
            assertThat(separate.candidates()).containsKey("CHECK_MIGRATION");
            assertThat(separate.fact().status()).isEqualTo(Status.CLARIFIED);
        }
    }

    @Test
    void confirmedCorrectionIsNotOverturnedByOlderHistoryOnTheNextTurn() {
        var old = saved(plan(fact("OLD"), CHOICE), "CHECK_LEGACY");
        var amended =
                saved(plan(fact("NEW").put("correction", true), CHOICE, old), "CHECK_MIGRATION");
        var latest = plan(fact("NEW"), CHOICE, old, amended);
        assertThat(latest.fact().status()).isEqualTo(Status.CLARIFIED);
        assertThat(latest.candidates()).containsOnlyKeys("VERIFY_EVIDENCE");
        var scopes = InterviewFactPlanning.priorFacts(List.of(old, amended), "ops");
        assertThat(scopes.getFirst()).containsEntry("value", "NEW").doesNotContainKey("quote");
        assertThat(InterviewFactPlanning.priorFacts(List.of(old, amended), "other")).isEmpty();
    }

    @Test
    void repetitionCannotBypassBudgetAndTransferNeverInventsAnAdvance() {
        var first = saved(plan(fact("NEW"), CHOICE), "CHECK_MIGRATION");
        var again = plan(fact("NEW").put("correction", true), CHOICE, first);
        assertThat(again.candidates()).containsOnlyKeys("VERIFY_EVIDENCE");
        assertThat(again.filtered()).containsEntry("CHECK_MIGRATION", "ALREADY_ASKED");
        var second = saved(again, "VERIFY_EVIDENCE");
        var exhausted = plan(fact("NEW"), CHOICE, first, second);
        assertThat(exhausted.candidates()).isEmpty();
        assertThat(exhausted.routing()).isEqualTo("FORCED_ADVANCE");
        var mustAsk = plan(fact("NEW"), route(Action.FOLLOW_UP), first, second);
        assertThat(mustAsk.routing()).isEqualTo("FORCED_FOLLOW_UP");
        assertThat(mustAsk.candidates()).containsOnlyKeys("TRANSFER_CONTEXT");
        assertThat(plan(fact("NEW"), route(Action.ADVANCE)).filtered())
                .containsEntry("CHECK_MIGRATION", "ROUTING_LIMIT");
        assertThat(plan(fact("NEW"), route(Action.FINISH)).routing()).isEqualTo("FINISH");
        var skipped = plan(fact("NEW"), CHOICE).select(JSON.createObjectNode(), Action.ADVANCE);
        assertThat(skipped.selectedGoalId()).isNull();
        assertThat(skipped.goals()).hasSize(1);
        assertThatThrownBy(() -> again.select(JSON.createObjectNode(), Action.FOLLOW_UP))
                .isInstanceOf(InterviewReviewRejected.class);
        assertThatThrownBy(
                        () ->
                                again.select(
                                        JSON.createObjectNode().put("targetId", "VERIFY_EVIDENCE"),
                                        Action.ADVANCE))
                .isInstanceOf(InterviewReviewRejected.class);
    }

    @Test
    void unknownMayCiteAnAnswerWithoutCreatingACheckButCannotJustifyAKnownFact() {
        var empty = JSON.createArrayNode();
        var unknown =
                InterviewFactPlanning.plan(fact("UNKNOWN"), empty, "导出说明", 1, CHOICE, List.of());
        assertThat(unknown.candidates()).containsOnlyKeys("CLARIFY_FACT");
        assertThat(unknown.fact().status()).isEqualTo(Status.OPEN);
        for (String answer : List.of("导出说明导出说明", "未提及")) {
            assertThatThrownBy(
                            () ->
                                    InterviewFactPlanning.plan(
                                            fact("UNKNOWN"), empty, answer, 1, CHOICE, List.of()))
                    .isInstanceOf(InterviewReviewRejected.class);
        }
        assertThatThrownBy(
                        () ->
                                InterviewFactPlanning.plan(
                                        fact("NEW"), empty, "导出说明", 1, CHOICE, List.of()))
                .isInstanceOf(InterviewReviewRejected.class);
        empty.addObject()
                .putArray("evidence")
                .addObject()
                .put("sourceId", "answer-1")
                .put("quote", "导出说明");
        assertThatThrownBy(
                        () ->
                                InterviewFactPlanning.plan(
                                        fact("OLD"), empty, "导出说明", 2, CHOICE, List.of()))
                .isInstanceOf(InterviewReviewRejected.class);
    }

    @ParameterizedTest
    @ValueSource(
            strings = {
                "badRelation",
                "badValue",
                "badSource",
                "scopeDelimiter",
                "empty",
                "oversize",
                "wrongType",
                "missing",
                "extra"
            })
    void rejectsMalformedAndOutOfScopeFacts(String mutation) {
        var fact = fact("NEW");
        switch (mutation) {
            case "badRelation" -> fact.put("relation", "OTHER");
            case "badValue" -> fact.put("value", "AFTER");
            case "badSource" -> fact.put("evidenceId", "E2");
            case "scopeDelimiter" -> fact.put("condition", "甲｜乙");
            case "empty" -> fact.put("stage", " ");
            case "oversize" -> fact.put("subject", "物".repeat(41));
            case "wrongType" -> fact.put("correction", "true");
            case "missing" -> fact.remove("quote");
            case "extra" -> fact.put("status", "CLARIFIED");
        }
        assertThatThrownBy(() -> plan(fact, CHOICE)).isInstanceOf(InterviewReviewRejected.class);
    }

    @Test
    void extensionsArePhaseSpecificAndDoNotRelaxTheDefaultProtocol() {
        String action =
                """
{"version":"phased-v2","phase":"ACTION","action":"COMPLETE","reason":"无相关关系","fact":null}
""";
        assertThat(InterviewDecisionContract.parseFactAction(JSON, action).path("fact").isNull())
                .isTrue();
        assertThatThrownBy(() -> InterviewDecisionContract.parse(JSON, action, "ACTION"))
                .isInstanceOf(InterviewReviewRejected.class);
        for (String bad :
                List.of(
                        action.replace("COMPLETE", "REVISE"),
                        action.replace("fact", "targetId"),
                        action.replace("null", "null,\"fact\":null"),
                        action + "{}")) {
            assertThatThrownBy(() -> InterviewDecisionContract.parseFactAction(JSON, bad))
                    .isInstanceOf(InterviewReviewRejected.class);
        }
    }
}
