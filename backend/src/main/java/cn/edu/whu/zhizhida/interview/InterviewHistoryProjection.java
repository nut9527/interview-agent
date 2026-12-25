package cn.edu.whu.zhizhida.interview;

import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

/** 只处理已按轮对齐的 FINAL 出站副本。相同值只保留一处，可从同一轮原样还原。 */
final class InterviewHistoryProjection {
    private InterviewHistoryProjection() {}

    static void compact(ArrayNode transcript) {
        for (int i = 2, round = 1; i < transcript.size(); i += 3, round++) {
            var answer = transcript.get(i - 1);
            var feedback = transcript.get(i);
            if (!"interviewer".equals(transcript.get(i - 2).path("speaker").asString())
                    || !"user".equals(answer.path("speaker").asString())
                    || !"system".equals(feedback.path("speaker").asString())
                    || !(feedback.path("digest") instanceof ObjectNode digest)
                    || digest.path("round").asInt() != round
                    || !(feedback.path("planningHistory") instanceof ObjectNode plan)
                    || !plan.path("round").equals(digest.path("round"))
                    || !(feedback.path("routingDecisions") instanceof ObjectNode route)
                    || !route.path("afterRound").equals(digest.path("round"))
                    || !route.path("from").isString()
                    || !route.path("from").equals(digest.path("competencyId"))
                    || !route.path("to").isString()
                    || !route.path("to").equals(plan.path("target"))) continue;

            // 保留 digest 的轮次、当前能力和路由的目标。不能用本轮建议的 probe 替代上一轮已回答的 probe。
            plan.remove("round");
            plan.remove("target");
            route.remove("afterRound");
            route.remove("from");
            // 仅完整相等时使用同轮引用。摘录、争议片段及相邻轮的重复回答仍各自保留。
            if (answer.path("content").isString()
                    && answer.path("content").equals(digest.path("evidence"))
                    && !digest.has("evidenceFrom")
                    && answer.path("content").asString().length() > 12) {
                digest.remove("evidence");
                digest.put("evidenceFrom", "user@" + round);
            }
        }
    }
}
