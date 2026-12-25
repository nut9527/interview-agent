package cn.edu.whu.zhizhida.ai;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import cn.edu.whu.zhizhida.ai.api.ModelUsage;
import cn.edu.whu.zhizhida.ai.api.ModelUsage.Status;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import tools.jackson.databind.json.JsonMapper;

class DeepSeekUsageTest {
    private final JsonMapper json = new JsonMapper();

    private ModelUsage parse(String extra) {
        var usage =
                json.createObjectNode()
                        .put("prompt_tokens", 10)
                        .put("completion_tokens", 5)
                        .put("total_tokens", 15);
        usage.setAll((tools.jackson.databind.node.ObjectNode) json.readTree(extra));
        return DeepSeekUsage.parse(usage);
    }

    @ParameterizedTest
    @ValueSource(ints = {0, 4, 10})
    void reportedSplitRoundTripsThroughTheAttemptLedger(int hit) {
        var usage =
                parse(
                        """
                {"prompt_cache_hit_tokens":%d,"prompt_cache_miss_tokens":%d}
                """
                                .formatted(hit, 10 - hit));
        assertThat(usage)
                .isEqualTo(
                        new ModelUsage(
                                Status.REPORTED,
                                10L,
                                5L,
                                15L,
                                Status.REPORTED,
                                (long) hit,
                                10L - hit));
        assertThat(json.readValue(json.valueToTree(usage).toString(), ModelUsage.class))
                .isEqualTo(usage);
    }

    @ParameterizedTest
    @ValueSource(
            strings = {
                "{}",
                "{\"prompt_cache_hit_tokens\":0}",
                "{\"prompt_cache_miss_tokens\":10}",
                "{\"prompt_cache_hit_tokens\":null,\"prompt_cache_miss_tokens\":10}"
            })
    void incompleteCacheCountsAreNotInferred(String fields) {
        assertThat(parse(fields))
                .isEqualTo(
                        new ModelUsage(Status.REPORTED, 10L, 5L, 15L, Status.MISSING, null, null));
    }

    @ParameterizedTest
    @ValueSource(
            strings = {
                "{\"prompt_cache_hit_tokens\":6,\"prompt_cache_miss_tokens\":5}",
                "{\"prompt_cache_hit_tokens\":-1,\"prompt_cache_miss_tokens\":11}",
                "{\"prompt_cache_hit_tokens\":11,\"prompt_cache_miss_tokens\":-1}",
                "{\"prompt_cache_hit_tokens\":\"5\",\"prompt_cache_miss_tokens\":5}",
                "{\"prompt_cache_hit_tokens\":5.0,\"prompt_cache_miss_tokens\":5}",
                "{\"prompt_cache_hit_tokens\":9223372036854775808,\"prompt_cache_miss_tokens\":0}",
                "{\"prompt_cache_hit_tokens\":0,\"prompt_cache_miss_tokens\":true}"
            })
    void invalidSplitDoesNotInvalidateTotalUsage(String fields) {
        assertThat(parse(fields))
                .isEqualTo(
                        new ModelUsage(Status.REPORTED, 10L, 5L, 15L, Status.INVALID, null, null));
    }

    @Test
    void unknownInputCannotProvideAReportedSplit() {
        assertThat(
                        parse(
                                """
                {"total_tokens":14,"prompt_cache_hit_tokens":7,"prompt_cache_miss_tokens":3}
                """))
                .isEqualTo(ModelUsage.unknown(Status.INVALID));
        assertThatThrownBy(
                        () ->
                                new ModelUsage(
                                        Status.MISSING, null, null, null, Status.REPORTED, 0L, 0L))
                .isInstanceOf(IllegalArgumentException.class);
        assertThatThrownBy(
                        () ->
                                new ModelUsage(
                                        Status.REPORTED, 10L, 5L, 15L, Status.MISSING, 0L, 10L))
                .isInstanceOf(IllegalArgumentException.class);
    }

    @Test
    void oldLedgerNeedsNoRewrite() {
        var old =
                json.readValue(
                        """
                {"status":"REPORTED","inputTokens":10,"outputTokens":5,"totalTokens":15}
                """,
                        ModelUsage.class);
        assertThat(old).isEqualTo(new ModelUsage(Status.REPORTED, 10L, 5L, 15L));
        assertThat(old.cacheStatus()).isEqualTo(Status.MISSING);
        assertThat(old.cacheHitTokens()).isNull();
        assertThat(old.cacheMissTokens()).isNull();
    }
}
