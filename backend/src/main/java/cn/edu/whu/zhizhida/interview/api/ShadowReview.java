package cn.edu.whu.zhizhida.interview.api;

import java.util.List;

/** 旁路意见只描述已经提交的主张，不写回面试评价。 */
public record ShadowReview(
        String runId,
        String status,
        int round,
        String trigger,
        String model,
        String policyVersion,
        String claim,
        String submittedFeedback,
        List<Quote> evidence,
        Verdict verdict,
        String failure,
        String usageStatus,
        Long totalTokens,
        Long elapsedMs) {
    public record Quote(String sourceId, String quote) {}

    public record Verdict(String status, String reason, List<Quote> citations) {}
}
