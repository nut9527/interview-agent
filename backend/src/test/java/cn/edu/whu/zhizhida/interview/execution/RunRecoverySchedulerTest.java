package cn.edu.whu.zhizhida.interview.execution;

import static org.assertj.core.api.Assertions.*;
import static org.mockito.Mockito.*;

import io.micrometer.core.instrument.simple.SimpleMeterRegistry;
import org.junit.jupiter.api.Test;

class RunRecoverySchedulerTest {
    @Test
    void firstReminderLeavesRoomForBothPollsEvenWithShortQueues() {
        assertThat(RunAdmission.firstReminderMillis(10)).isEqualTo(2500);
        assertThat(RunAdmission.firstReminderMillis(90)).isEqualTo(15000);
        assertThat(RunRecoveryScheduler.defaultIntervalMillis(10, 500)).isEqualTo(5000);
        for (int seconds = 1; seconds <= 90; seconds++) {
            long scan = RunRecoveryScheduler.defaultIntervalMillis(seconds, 500);
            assertThat(scan).isBetween(100L, 5000L);
            assertThat(RunAdmission.firstReminderMillis(seconds) + scan + 500)
                    .as("queue duration: %s seconds", seconds)
                    .isLessThan(seconds * 1000L);
        }
    }

    @Test
    void transientDatabaseFailureIsVisibleAndNextSweepRecovers() {
        var store = mock(InterviewRunStore.class);
        var metrics = new SimpleMeterRegistry();
        var scheduler = new RunRecoveryScheduler(store, metrics);
        doThrow(new IllegalStateException()).doNothing().when(store).recoverDispatches();
        scheduler.recover();
        assertThat(
                        metrics.get("zhizhida.run.recovery")
                                .tag("outcome", "unavailable")
                                .counter()
                                .count())
                .isEqualTo(1);
        assertThat(metrics.get("zhizhida.run.recovery.last.success.seconds").gauge().value())
                .isNaN();
        scheduler.recover();
        assertThat(metrics.get("zhizhida.run.recovery.last.success.seconds").gauge().value())
                .isPositive();
        verify(store, times(2)).recoverDispatches();
    }
}
