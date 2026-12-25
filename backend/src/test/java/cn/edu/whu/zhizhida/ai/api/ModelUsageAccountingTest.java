package cn.edu.whu.zhizhida.ai.api;

import static cn.edu.whu.zhizhida.ai.api.ModelUsage.Status.*;
import static org.assertj.core.api.Assertions.*;

import org.junit.jupiter.api.Test;

class ModelUsageAccountingTest {
    @Test
    void reportedTotalsMustBeWholeNonnegativeAndBalanced() {
        for (Long[] parts :
                new Long[][] {
                    {null, 1L, 1L},
                    {1L, null, 1L},
                    {1L, 1L, null},
                    {-1L, 1L, 0L},
                    {2L, -1L, 1L},
                    {1L, 1L, -1L},
                    {3L, 0L, 2L},
                    {1L, 1L, 3L},
                    {Long.MAX_VALUE, 1L, Long.MAX_VALUE}
                }) {
            assertThatIllegalArgumentException()
                    .isThrownBy(() -> new ModelUsage(REPORTED, parts[0], parts[1], parts[2]));
        }
        assertThat(new ModelUsage(REPORTED, Long.MAX_VALUE, 0L, Long.MAX_VALUE).totalTokens())
                .isEqualTo(Long.MAX_VALUE);
    }

    @Test
    void missingValuesRemainUnknownEvenWhenOlderRecordsLackACacheStatus() {
        var old = new ModelUsage(REPORTED, 3L, 1L, 4L, null, null, null);
        assertThat(old.cacheStatus()).isEqualTo(MISSING);
        assertThat(old.cacheHitTokens()).isNull();
        assertThat(old.cacheMissTokens()).isNull();
        for (Long[] parts : new Long[][] {{0L, null, null}, {null, 0L, null}, {null, null, 0L}}) {
            assertThatIllegalArgumentException()
                    .isThrownBy(() -> new ModelUsage(INVALID, parts[0], parts[1], parts[2]));
        }
        assertThatIllegalArgumentException()
                .isThrownBy(() -> new ModelUsage(MISSING, null, null, null, REPORTED, 0L, 0L));
    }

    @Test
    void cacheSplitAccountsForInputOnly() {
        for (Long[] parts :
                new Long[][] {{null, 3L}, {3L, null}, {-1L, 4L}, {4L, -1L}, {3L, 1L}, {0L, 2L}}) {
            assertThatIllegalArgumentException()
                    .isThrownBy(
                            () ->
                                    new ModelUsage(
                                            REPORTED, 3L, 1L, 4L, REPORTED, parts[0], parts[1]));
        }
        assertThatIllegalArgumentException()
                .isThrownBy(() -> new ModelUsage(REPORTED, 3L, 1L, 4L, MISSING, 0L, null));
        assertThatIllegalArgumentException()
                .isThrownBy(() -> new ModelUsage(REPORTED, 3L, 1L, 4L, INVALID, null, 0L));
        assertThat(new ModelUsage(REPORTED, 3L, 1L, 4L, REPORTED, 0L, 3L).cacheHitTokens())
                .isZero();
    }
}
