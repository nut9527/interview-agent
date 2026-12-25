package cn.edu.whu.zhizhida.observability;

import io.micrometer.core.instrument.MeterRegistry;
import java.util.concurrent.TimeUnit;
import org.springframework.stereotype.Component;

/** 指标仅使用有限枚举标签，不附带用户、请求编号、提示词或岗位编号。 */
@Component
public class BusinessMetrics {
    private static final BusinessMetrics DISABLED =
            new BusinessMetrics(
                    new io.micrometer.core.instrument.composite.CompositeMeterRegistry());

    /** AI 操作仅表示模型协议与 JSON 解析结果，各业务能力单独记录业务执行结果。 */
    public enum Operation {
        AI,
        AI_HTTP,
        RESUME_OPTIMIZE,
        INTERVIEW_OPENING,
        INTERVIEW_REVIEW,
        INTERVIEW_REPAIR,
        INTERVIEW_OPENING_REPAIR,
        INTERVIEW_ANSWER,
        QUOTA
    }

    public enum Outcome {
        SUCCESS,
        FAILURE,
        DEGRADED,
        REJECTED,
        CONFLICT
    }

    public enum RunOutcome {
        SUCCEEDED,
        FAILED,
        CANCELLED,
        EXPIRED
    }

    private final MeterRegistry registry;

    public BusinessMetrics(MeterRegistry registry) {
        this.registry = registry;
    }

    public static BusinessMetrics disabled() {
        return DISABLED;
    }

    public <T> T measure(Operation operation, java.util.function.Supplier<T> call) {
        long started = System.nanoTime();
        try {
            T result = call.get();
            record(operation, Outcome.SUCCESS, System.nanoTime() - started);
            return result;
        } catch (RuntimeException ex) {
            record(operation, Outcome.FAILURE, System.nanoTime() - started);
            throw ex;
        }
    }

    public void modelUsage(cn.edu.whu.zhizhida.ai.api.ModelUsage usage) {
        registry.counter(
                        "zhizhida.ai.usage",
                        "status",
                        usage.status().name().toLowerCase(java.util.Locale.ROOT))
                .increment();
        registry.counter(
                        "zhizhida.ai.cache.usage",
                        "status",
                        usage.cacheStatus().name().toLowerCase(java.util.Locale.ROOT))
                .increment();
        if (usage.cacheStatus() == cn.edu.whu.zhizhida.ai.api.ModelUsage.Status.REPORTED) {
            registry.counter("zhizhida.ai.cache.tokens", "kind", "hit")
                    .increment(usage.cacheHitTokens());
            registry.counter("zhizhida.ai.cache.tokens", "kind", "miss")
                    .increment(usage.cacheMissTokens());
        }
        if (usage.status() == cn.edu.whu.zhizhida.ai.api.ModelUsage.Status.REPORTED) {
            registry.counter("zhizhida.ai.tokens", "kind", "input").increment(usage.inputTokens());
            registry.counter("zhizhida.ai.tokens", "kind", "output")
                    .increment(usage.outputTokens());
            registry.counter("zhizhida.ai.tokens", "kind", "total").increment(usage.totalTokens());
        }
    }

    public void record(Operation operation, Outcome outcome, long nanos) {
        registry.timer(
                        "zhizhida.business",
                        "operation",
                        operation.name().toLowerCase(java.util.Locale.ROOT),
                        "outcome",
                        outcome.name().toLowerCase(java.util.Locale.ROOT))
                .record(Math.max(0, nanos), TimeUnit.NANOSECONDS);
    }

    /** 仅在终态事务提交后记录；恢复、重复取消与回滚都不增加计数。 */
    public void runFinished(RunOutcome outcome, long elapsedMillis, Long queueMillis) {
        String status = outcome.name().toLowerCase(java.util.Locale.ROOT);
        registry.counter("zhizhida.run.completed", "status", status).increment();
        registry.timer("zhizhida.run.duration", "status", status)
                .record(Math.max(0, elapsedMillis), TimeUnit.MILLISECONDS);
        // 只统计实际开始过的任务。接管不重置首次领取时间，取消与排队超时可能从未开工。
        if (queueMillis == null) {
            registry.counter("zhizhida.run.never.started", "status", status).increment();
        } else {
            registry.timer("zhizhida.run.queue.duration", "status", status)
                    .record(Math.max(0, queueMillis), TimeUnit.MILLISECONDS);
            registry.timer("zhizhida.run.execution.duration", "status", status)
                    .record(Math.max(0, elapsedMillis - queueMillis), TimeUnit.MILLISECONDS);
        }
    }
}
