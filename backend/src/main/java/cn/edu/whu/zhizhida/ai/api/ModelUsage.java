package cn.edu.whu.zhizhida.ai.api;

/** 记录供应商报告的模型令牌数，不代表预占额度或计费金额；未知用量不等于零。 */
public record ModelUsage(
        Status status,
        Long inputTokens,
        Long outputTokens,
        Long totalTokens,
        Status cacheStatus,
        Long cacheHitTokens,
        Long cacheMissTokens) {
    public enum Status {
        REPORTED,
        MISSING,
        INVALID
    }

    public ModelUsage(Status status, Long inputTokens, Long outputTokens, Long totalTokens) {
        this(status, inputTokens, outputTokens, totalTokens, Status.MISSING, null, null);
    }

    public ModelUsage {
        java.util.Objects.requireNonNull(status);
        if (status == Status.REPORTED) {
            if (inputTokens == null
                    || outputTokens == null
                    || totalTokens == null
                    || inputTokens < 0
                    || outputTokens < 0
                    || totalTokens < 0
                    || totalTokens < inputTokens
                    || totalTokens - inputTokens != outputTokens) {
                throw new IllegalArgumentException("Invalid reported model token usage");
            }
        } else if (inputTokens != null || outputTokens != null || totalTokens != null) {
            throw new IllegalArgumentException("Unknown usage must not contain token estimates");
        }
        // 老的 usage_json 没有缓存字段，不能把缺失的拆分解释为零命中。
        if (cacheStatus == null) cacheStatus = Status.MISSING;
        if (cacheStatus == Status.REPORTED) {
            if (status != Status.REPORTED
                    || cacheHitTokens == null
                    || cacheMissTokens == null
                    || cacheHitTokens < 0
                    || cacheMissTokens < 0
                    || inputTokens - cacheHitTokens != cacheMissTokens)
                throw new IllegalArgumentException("Invalid reported prompt cache usage");
        } else if (cacheHitTokens != null || cacheMissTokens != null) {
            throw new IllegalArgumentException(
                    "Unknown cache usage must not contain token estimates");
        }
    }

    public static ModelUsage unknown(Status status) {
        return new ModelUsage(status, null, null, null);
    }
}
