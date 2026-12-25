package cn.edu.whu.zhizhida.ai;

import cn.edu.whu.zhizhida.ai.api.ModelUsage;
import cn.edu.whu.zhizhida.ai.api.ModelUsage.Status;
import tools.jackson.databind.JsonNode;

/** JSON 与工具对话共用供应商用量协议；缺失或非法用量不记作零消耗。 */
final class DeepSeekUsage {
    private DeepSeekUsage() {}

    static ModelUsage parse(JsonNode node) {
        if (node.isMissingNode() || node.isNull()) {
            return ModelUsage.unknown(Status.MISSING);
        }
        JsonNode input = node.path("prompt_tokens");
        JsonNode output = node.path("completion_tokens");
        JsonNode total = node.path("total_tokens");
        if (!count(input)
                || !count(output)
                || !count(total)
                || total.longValue() - input.longValue() != output.longValue())
            return ModelUsage.unknown(Status.INVALID);

        // 拆分异常不应抹掉已核对的总量，也不能据此推算缺失的另一侧。
        JsonNode hit = node.path("prompt_cache_hit_tokens");
        JsonNode miss = node.path("prompt_cache_miss_tokens");
        Status cache = cacheStatus(input.longValue(), hit, miss);
        return new ModelUsage(
                Status.REPORTED,
                input.longValue(),
                output.longValue(),
                total.longValue(),
                cache,
                cache == Status.REPORTED ? hit.longValue() : null,
                cache == Status.REPORTED ? miss.longValue() : null);
    }

    private static boolean count(JsonNode node) {
        return node.isIntegralNumber() && node.canConvertToLong() && node.longValue() >= 0;
    }

    private static Status cacheStatus(long input, JsonNode hit, JsonNode miss) {
        boolean hasHit = !hit.isMissingNode() && !hit.isNull();
        boolean hasMiss = !miss.isMissingNode() && !miss.isNull();
        if ((hasHit && !count(hit)) || (hasMiss && !count(miss))) return Status.INVALID;
        if (!hasHit || !hasMiss) return Status.MISSING;
        return input - hit.longValue() == miss.longValue() ? Status.REPORTED : Status.INVALID;
    }
}
