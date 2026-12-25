package cn.edu.whu.zhizhida.interview.api;

import cn.edu.whu.zhizhida.interview.api.InterviewAgentState.Probe;
import java.util.List;

/** 每轮选定的验证目标与引用依据；历史多候选记录保持原样。 */
public record InterviewPlanning() {
    public enum Dimension {
        EVIDENCE_SUFFICIENCY,
        TECHNICAL_CORRECTNESS,
        CAUSAL_EXPLANATION,
        TRADEOFFS,
        RESPONSIBILITY,
        EXPRESSION
    }

    public enum Scenario {
        CURRENT,
        FAILURE,
        ALTERNATIVE,
        NEW_CONTEXT,
        MEASUREMENT
    }

    public enum GapStatus {
        NOT_OBSERVED,
        DISPUTED,
        NEEDS_VERIFICATION,
        NOT_APPLICABLE
    }

    public record Focus(
            Dimension dimension,
            Scenario scenario,
            String claimToVerify,
            String expectedEvidence) {}

    public record QuestionIntent(
            String competencyId,
            Probe probe,
            Dimension dimension,
            Scenario scenario,
            String claimToVerify,
            String expectedEvidence,
            String quote,
            int offsetStart,
            int offsetEnd,
            InterviewDifficulty effectiveDifficulty,
            String question) {}

    public record EvidenceGap(
            String gapId,
            Dimension dimension,
            GapStatus status,
            String target,
            String sourceId,
            String sourceVersion,
            String normalizationVersion,
            int offsetStart,
            int offsetEnd,
            String quote) {}

    public record Candidate(
            String intentKey, QuestionIntent intent, EvidenceGap gap, int priority) {}

    public enum ReviewStatus {
        OPEN,
        CLARIFIED,
        DISPUTED
    }

    /** 目标来自哪一轮与本次依据来自哪一轮分别保存。只表示模型对自述的判断。 */
    public record GoalReview(
            int targetRound,
            ReviewStatus status,
            String sourceId,
            String sourceVersion,
            int offsetStart,
            int offsetEnd,
            String quote) {}

    public record PlanRevision(
            int revision,
            int afterRound,
            String policyVersion,
            InterviewDifficulty baseDifficulty,
            List<Candidate> candidates,
            List<String> rejectedReasons,
            String selectedIntentKey,
            boolean fallback,
            String reason,
            @com.fasterxml.jackson.annotation.JsonInclude(
                            com.fasterxml.jackson.annotation.JsonInclude.Include.NON_NULL)
                    GoalReview goalReview) {
        public PlanRevision {
            candidates = List.copyOf(candidates);
            rejectedReasons = List.copyOf(rejectedReasons);
        }

        public PlanRevision(
                int revision,
                int afterRound,
                String policyVersion,
                InterviewDifficulty baseDifficulty,
                List<Candidate> candidates,
                List<String> rejectedReasons,
                String selectedIntentKey,
                boolean fallback,
                String reason) {
            this(
                    revision,
                    afterRound,
                    policyVersion,
                    baseDifficulty,
                    candidates,
                    rejectedReasons,
                    selectedIntentKey,
                    fallback,
                    reason,
                    null);
        }

        public PlanRevision withReview(GoalReview review) {
            return new PlanRevision(
                    revision,
                    afterRound,
                    policyVersion,
                    baseDifficulty,
                    candidates,
                    rejectedReasons,
                    selectedIntentKey,
                    fallback,
                    reason,
                    review);
        }
    }
}
