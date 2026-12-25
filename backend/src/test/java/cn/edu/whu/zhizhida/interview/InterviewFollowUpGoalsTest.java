package cn.edu.whu.zhizhida.interview;

import static org.assertj.core.api.Assertions.assertThat;

import cn.edu.whu.zhizhida.interview.api.InterviewAgentState;
import cn.edu.whu.zhizhida.interview.api.InterviewAgentState.Competency;
import cn.edu.whu.zhizhida.interview.api.InterviewAgentState.Decision;
import cn.edu.whu.zhizhida.interview.api.InterviewAgentState.Evaluation;
import cn.edu.whu.zhizhida.interview.api.InterviewFollowUpGoals;
import cn.edu.whu.zhizhida.interview.api.InterviewFollowUpGoals.Goal;
import cn.edu.whu.zhizhida.interview.api.InterviewFollowUpGoals.Status;
import java.util.List;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.json.JsonMapper;

class InterviewFollowUpGoalsTest {
    private final JsonMapper json = new JsonMapper();

    @Test
    void olderEvaluationsRoundTripWithoutAGoalSnapshot() {
        var evaluation =
                json.readValue(
                        """
                {"round":1,"competencyId":"delivery"}
                """,
                        Evaluation.class);

        assertThat(evaluation.followUpGoals()).isNull();
        assertThat(json.valueToTree(evaluation).has("followUpGoals")).isFalse();
    }

    @Test
    void checkpointsRetainGoalEvidenceOnlyFromVisibleRounds() {
        var decision =
                new Decision(
                        InterviewAgentState.Level.PARTIAL,
                        "确认时序",
                        "缺少恢复边界",
                        InterviewAgentState.Action.FOLLOW_UP,
                        "delivery",
                        "核对失败语义",
                        "说明补偿策略");
        var original =
                new InterviewAgentState(
                        "v3",
                        "controlled",
                        List.of(new Competency("delivery", "消息交付", "确认策略")),
                        "delivery",
                        List.of(
                                new Evaluation(1, "delivery", decision),
                                new Evaluation(2, "delivery", decision)));

        var first =
                new InterviewFollowUpGoals(
                        List.of(new Goal("ACK_ORDER", "确认时序", Status.OPEN, null, null)),
                        "ACK_ORDER");
        var second =
                new InterviewFollowUpGoals(
                        List.of(
                                new Goal(
                                        "ACK_ORDER",
                                        "确认时序",
                                        Status.CLARIFIED,
                                        2,
                                        "提交后再确认",
                                        "AFTER_COMMIT")),
                        null);
        var state =
                original.withFollowUpGoals(1, first)
                        .withFollowUpGoals(2, second)
                        .withKnowledgeSources(2, List.of())
                        .withAssessment(2, null)
                        .withMaterialReview(2, null);

        var persisted = json.readValue(json.writeValueAsString(state), InterviewAgentState.class);
        assertThat(persisted.evaluations().get(1).followUpGoals()).isEqualTo(second);
        assertThat(persisted.through(1).evaluations())
                .extracting(Evaluation::followUpGoals)
                .containsExactly(first);
        assertThat(original.evaluations())
                .extracting(Evaluation::followUpGoals)
                .containsOnlyNulls();
    }
}
