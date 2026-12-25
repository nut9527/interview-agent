package cn.edu.whu.zhizhida.interview.api;

import com.fasterxml.jackson.annotation.JsonInclude;
import java.util.List;

/** 某轮面试提交时的追问目标，以及来自已提交回答的证据。 */
public record InterviewFollowUpGoals(
        List<Goal> goals, @JsonInclude(JsonInclude.Include.NON_NULL) String selectedGoalId) {
    public InterviewFollowUpGoals {
        goals = List.copyOf(goals);
    }

    public enum Status {
        OPEN,
        CLARIFIED,
        DISPUTED
    }

    public record Goal(
            String id,
            String label,
            Status status,
            @JsonInclude(JsonInclude.Include.NON_NULL) Integer answerRound,
            @JsonInclude(JsonInclude.Include.NON_NULL) String quote,
            @JsonInclude(JsonInclude.Include.NON_NULL) String condition) {
        public Goal(String id, String label, Status status, Integer answerRound, String quote) {
            this(id, label, status, answerRound, quote, null);
        }
    }
}
