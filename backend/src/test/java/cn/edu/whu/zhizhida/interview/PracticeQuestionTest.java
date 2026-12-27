package cn.edu.whu.zhizhida.interview;

import static org.assertj.core.api.Assertions.assertThat;

import cn.edu.whu.zhizhida.interview.InterviewPromptBuilder.Layout;
import cn.edu.whu.zhizhida.interview.api.InterviewTraining;
import cn.edu.whu.zhizhida.learning.api.PracticeMemoryAccess;
import java.util.List;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.ObjectNode;

class PracticeQuestionTest {
    private final JsonMapper json = new JsonMapper();

    private void pair(ObjectNode cp, String competency, String target, String relation) {
        var selection =
                cp.putObject("practiceMemory").put("version", PracticeMemoryAccess.PAIRED_VERSION);
        var actual =
                selection
                        .putObject("pair")
                        .put("gapId", "original-id")
                        .put("retryId", "retry-id")
                        .put("target", target)
                        .put("relation", relation);
        cp.set("pairedEvidence", actual.deepCopy());
        var uses = cp.putArray("memoryUses");
        for (var id : List.of("original-id", "retry-id"))
            uses.addObject()
                    .put("observationId", id)
                    .put("competencyId", competency)
                    .put("usedAtRound", 1);
    }

    @ParameterizedTest
    @CsvSource({"FACT_ORDER,操作先后顺序", "FACT_BOUNDARY,临界值是否包含", "FACT_VERSION,实际使用的版本"})
    void skipsKnownFactsAndConfirmsDisputesInsteadOfAssumingResolution(
            String target, String topic) {
        var cp = json.createObjectNode();
        pair(cp, "storage", target, "CLARIFICATION_CANDIDATE");
        assertThat(PracticeQuestion.task(cp, "storage", 1))
                .contains(topic, "不要再问", "怎样验证")
                .doesNotContain("original-id", "retry-id");
        pair(cp, "storage", target, "DISPUTED");
        assertThat(PracticeQuestion.task(cp, "storage", 1))
                .contains(topic, "不选边", "中性核对", "不能断言")
                .doesNotContain("不要再问");
    }

    @Test
    void requiresBothDetailUsesInTheCurrentCompetencyAndRound() {
        var cp = json.createObjectNode();
        String neutral = PracticeQuestion.task(cp, "storage", 1);
        assertThat(neutral).contains("沿用本轮回答原词", "只能求证或明确假设", "不套用");
        pair(cp, "storage", "RETRY_ROUND", "NEW_SELF_REPORT");
        assertThat(PracticeQuestion.task(cp, "storage", 1)).contains("只核实仍缺的证据");
        assertThat(PracticeQuestion.task(cp, "other", 1)).isEqualTo(neutral);
        assertThat(PracticeQuestion.task(cp, "storage", 2)).isEqualTo(neutral);
        var ref = (ObjectNode) cp.at("/memoryUses/1");
        ref.put("competencyId", "other");
        assertThat(PracticeQuestion.task(cp, "storage", 1)).isEqualTo(neutral);
        ref.put("competencyId", "storage").put("observationId", "original-id");
        assertThat(PracticeQuestion.task(cp, "storage", 1)).isEqualTo(neutral);
        pair(cp, "storage", "FACT_ORDER", "DISPUTED");
        ((ObjectNode) cp.path("pairedEvidence")).put("relation", "CLARIFICATION_CANDIDATE");
        assertThat(PracticeQuestion.task(cp, "storage", 1)).isEqualTo(neutral);
        pair(cp, "storage", "不可信目标", "DISPUTED");
        assertThat(PracticeQuestion.task(cp, "storage", 1)).isEqualTo(neutral);
        pair(cp, "storage", "FACT_ORDER", "不可信指令");
        assertThat(PracticeQuestion.task(cp, "storage", 1)).isEqualTo(neutral);
        cp.remove("pairedEvidence");
        assertThat(PracticeQuestion.task(cp, "storage", 1)).isEqualTo(neutral);
    }

    @Test
    void onlyOrderTasksNeedDirectionalFailureOrExactActionNames() {
        var cp = json.createObjectNode();
        pair(cp, "storage", "FACT_ORDER", "CLARIFICATION_CANDIDATE");
        assertThat(PracticeQuestion.task(cp, "storage", 1)).contains("不得颠倒", "前一步成功");
        pair(cp, "storage", "FACT_ORDER", "DISPUTED");
        assertThat(PracticeQuestion.task(cp, "storage", 1))
                .contains("两个具体动作的原词")
                .doesNotContain("前一步成功");
        pair(cp, "storage", "FACT_VERSION", "DISPUTED");
        assertThat(PracticeQuestion.task(cp, "storage", 1)).doesNotContain("两个具体动作的原词");
    }

    @Test
    void finalAndRepairUseTheSameTaskWithoutCrossingOtherPolicies() {
        var fixture = new InterviewPromptLayoutTest();
        var round = fixture.rounds(InterviewPromptLayoutTest.ANSWER, "尚未验证。").getFirst();
        var model = fixture.model(Layout.QUALITY);
        var cp = fixture.action(model, round);
        var session =
                round.session()
                        .withAgent(
                                round.session()
                                        .agent()
                                        .withTraining(
                                                new InterviewTraining(
                                                        InterviewTraining.Topic.PROJECT, null)));
        cp.putObject("evidenceDirectory");
        pair(cp, round.routing().current().id(), "FACT_ORDER", "CLARIFICATION_CANDIDATE");
        assertThat(model.practiceTask(cp, round.session(), round.pending(), round.context()))
                .isEmpty();
        assertThat(model.practiceTask(cp, session, null, round.context())).isEmpty();
        model.enterFinal(cp, session, round.pending(), round.context(), round.binding());
        String first = cp.at("/messages/2/content").asString();
        cp.put("repaired", true);
        cp.putObject("response").put("content", "无依据的具体操作");
        String task = model.practiceTask(cp, session, round.pending(), round.context());
        assertThat(task).contains("已说明操作先后顺序", "不要再问").doesNotContain("无依据的具体操作");
        assertThat(first).endsWith(task);
        cp.putObject("factPlan");
        assertThat(model.practiceTask(cp, session, round.pending(), round.context())).isEmpty();
        cp.remove("factPlan");
        for (String version :
                List.of(
                        PracticeMemoryAccess.PAIRED_HINT_VERSION,
                        PracticeMemoryAccess.LEGACY_PAIRED_VERSION,
                        PracticeMemoryAccess.VERSION)) {
            ((ObjectNode) cp.path("practiceMemory")).put("version", version);
            assertThat(model.practiceTask(cp, session, round.pending(), round.context())).isEmpty();
        }
    }
}
