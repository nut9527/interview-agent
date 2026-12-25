package cn.edu.whu.zhizhida.interview;

import static org.assertj.core.api.Assertions.assertThat;

import cn.edu.whu.zhizhida.interview.InterviewPromptBuilder.Layout;
import cn.edu.whu.zhizhida.interview.api.InterviewAgentState.Level;
import java.util.List;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

class InterviewHistoryProjectionTest {
    private final InterviewPromptLayoutTest fixture = new InterviewPromptLayoutTest();

    // 不从原检查点取任何值，只靠发给模型的同一轮输入还原历史。
    static void assertReversible(JsonNode before, JsonNode after) {
        var restored = after.deepCopy();
        var turns = restored.path("transcript");
        for (int i = 2; i < turns.size(); i += 3) {
            var feedback = turns.get(i);
            if (!(feedback.path("digest") instanceof ObjectNode digest)
                    || !(feedback.path("planningHistory") instanceof ObjectNode plan)
                    || !(feedback.path("routingDecisions") instanceof ObjectNode route)) continue;
            if (digest.has("evidenceFrom")) {
                assertThat(digest.remove("evidenceFrom").asString())
                        .isEqualTo("user@" + digest.path("round").asInt());
                assertThat(turns.get(i - 1).path("speaker").asString()).isEqualTo("user");
                digest.set("evidence", turns.get(i - 1).path("content"));
            }
            if (!plan.has("round")) plan.set("round", digest.path("round"));
            if (!plan.has("target")) plan.set("target", route.path("to"));
            if (!route.has("afterRound")) route.set("afterRound", digest.path("round"));
            if (!route.has("from")) route.set("from", digest.path("competencyId"));
        }
        assertThat(restored).isEqualTo(before);
    }

    private ObjectNode render(InterviewPromptLayoutTest.Round round, Layout layout) {
        var model = fixture.model(layout);
        var cp = fixture.action(model, round);
        model.enterFinal(cp, round.session(), round.pending(), round.context(), round.binding());
        return (ObjectNode) fixture.input(cp);
    }

    @Test
    void truncatedHistoryAndLatestAnswerRetainTheBaselineProjection() {
        String first = InterviewPromptLayoutTest.ANSWER + "旧内容".repeat(240);
        String latest = "当前回答\r\n😃".repeat(80);
        var round = fixture.rounds(first, latest).getLast();
        var baseline = render(round, Layout.CONTEXTUAL);
        assertThat(baseline.path("contextTruncated").asBoolean()).isTrue();
        var result = render(round, Layout.HISTORY);
        assertThat(result).isEqualTo(baseline);
        assertThat(result.at("/transcript/7/content").asString()).isEqualTo(latest);
    }

    @ParameterizedTest
    @ValueSource(strings = {"target", "competencyId", "round", "speaker", "missing"})
    void inconsistentHistoryNeverGetsInferredFromNearbyRounds(String issue) {
        var round =
                fixture.rounds(
                                List.of(InterviewPromptLayoutTest.ANSWER, "第二轮的不同原文"),
                                3,
                                Level.PARTIAL)
                        .getLast();
        var turns = (ArrayNode) render(round, Layout.CONTEXTUAL).path("transcript");
        var feedback = (ObjectNode) turns.get(2);
        switch (issue) {
            case "target" -> feedback.withObject("planningHistory").put("target", "other");
            case "competencyId" -> feedback.withObject("digest").put("competencyId", "other");
            case "round" -> feedback.withObject("routingDecisions").put("afterRound", 2);
            case "speaker" -> ((ObjectNode) turns.get(1)).put("speaker", "system");
            case "missing" -> feedback.remove("digest");
        }
        var saved = turns.deepCopy();
        InterviewHistoryProjection.compact(turns);
        assertThat(turns).isEqualTo(saved);
    }
}
