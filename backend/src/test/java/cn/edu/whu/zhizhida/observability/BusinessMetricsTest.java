package cn.edu.whu.zhizhida.observability;

import static org.assertj.core.api.Assertions.assertThat;

import cn.edu.whu.zhizhida.observability.BusinessMetrics.RunOutcome;
import io.micrometer.core.instrument.Tag;
import io.micrometer.core.instrument.simple.SimpleMeterRegistry;
import java.util.Locale;
import java.util.concurrent.TimeUnit;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.EnumSource;

class BusinessMetricsTest {
    @ParameterizedTest
    @EnumSource(RunOutcome.class)
    void startedRunsSplitElapsedTimeAndCountImmediateClaims(RunOutcome outcome) {
        var registry = new SimpleMeterRegistry();
        try {
            var metrics = new BusinessMetrics(registry);
            var status = outcome.name().toLowerCase(Locale.ROOT);
            metrics.runFinished(outcome, 1250, 300L);
            metrics.runFinished(outcome, 50, 0L);

            assertThat(
                            registry.get("zhizhida.run.completed")
                                    .tag("status", status)
                                    .counter()
                                    .count())
                    .isEqualTo(2);
            assertThat(registry.find("zhizhida.run.never.started").counter()).isNull();
            assertDuration(registry, status, "duration", 2, 1300);
            assertDuration(registry, status, "queue.duration", 2, 300);
            assertDuration(registry, status, "execution.duration", 2, 1000);
            registry.getMeters()
                    .forEach(
                            meter ->
                                    assertThat(meter.getId().getTags())
                                            .containsExactly(Tag.of("status", status)));
        } finally {
            registry.close();
        }
    }

    @ParameterizedTest
    @EnumSource(
            value = RunOutcome.class,
            names = {"EXPIRED", "CANCELLED"})
    void neverStartedRunsCountTowardsTotalWithoutAddingZeroDurationSamples(RunOutcome outcome) {
        var registry = new SimpleMeterRegistry();
        try {
            var metrics = new BusinessMetrics(registry);
            var status = outcome.name().toLowerCase(Locale.ROOT);
            metrics.runFinished(outcome, 10000, null);
            assertThat(registry.find("zhizhida.run.queue.duration").timer()).isNull();
            assertThat(registry.find("zhizhida.run.execution.duration").timer()).isNull();

            // 同一终态既可能在排队中产生，也可能发生在领取后。分段计时只纳入后者。
            metrics.runFinished(outcome, 2000, 400L);
            assertThat(
                            registry.get("zhizhida.run.completed")
                                    .tag("status", status)
                                    .counter()
                                    .count())
                    .isEqualTo(2);
            assertThat(
                            registry.get("zhizhida.run.never.started")
                                    .tag("status", status)
                                    .counter()
                                    .count())
                    .isOne();
            assertDuration(registry, status, "duration", 2, 12000);
            assertDuration(registry, status, "queue.duration", 1, 400);
            assertDuration(registry, status, "execution.duration", 1, 1600);
        } finally {
            registry.close();
        }
    }

    private static void assertDuration(
            SimpleMeterRegistry registry, String status, String suffix, long count, long millis) {
        var timer = registry.get("zhizhida.run." + suffix).tag("status", status).timer();
        assertThat(timer.count()).isEqualTo(count);
        assertThat(timer.totalTime(TimeUnit.MILLISECONDS)).isEqualTo(millis);
    }
}
