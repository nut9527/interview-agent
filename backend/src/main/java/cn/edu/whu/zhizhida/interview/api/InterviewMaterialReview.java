package cn.edu.whu.zhizhida.interview.api;

/** A committed turn's material decision. The answer quote is attributed to its original round. */
public record InterviewMaterialReview(
        InterviewMaterialAnalysisAccess.Finding finding,
        Status status,
        Integer answerRound,
        String answerQuote) {
    public enum Status {
        ASK,
        CLARIFIED,
        DEFER
    }
}
