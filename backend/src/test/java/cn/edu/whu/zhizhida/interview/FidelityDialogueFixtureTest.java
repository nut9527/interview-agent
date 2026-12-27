package cn.edu.whu.zhizhida.interview;

import static org.assertj.core.api.Assertions.assertThat;

import cn.edu.whu.zhizhida.interview.api.InterviewAgentState;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;

class FidelityDialogueFixtureTest {
    @Test
    void changeAppearsOnceEvenWhenTheSecondTurnAdvancesToAnotherCompetency() {
        var expected =
                Map.of(
                        "e01", "ORDER/DEDUP_AFTER/BEFORE",
                        "e02", "BOUNDARY/CLARIFY_FACT/INCLUSIVE",
                        "e03", "VERSION/CHECK_LEGACY/NEW");
        expected.forEach(
                (id, label) -> {
                    var script = FidelityDialogueLiveIT.SCRIPTS.get(id);
                    assertThat(
                                    script.topic()
                                            + "/"
                                            + script.expected()
                                            + "/"
                                            + script.secondValue())
                            .isEqualTo(label);
                    var first = state("experience", "experience");
                    assertThat(script.respond(1, first)).isEqualTo(script.answer());
                    assertThat(script.respond(2, first)).isEqualTo(script.secondAnswer());
                    var replies =
                            Map.of(
                                    "problem", script.problem(),
                                    "collaboration", script.collaboration(),
                                    "expertise", script.expertise(),
                                    "delivery", script.delivery());
                    replies.forEach(
                            (competency, response) -> {
                                var next = state("experience", competency);
                                assertThat(script.respond(2, next))
                                        .isEqualTo(script.secondAnswer() + response.initial());
                                assertThat(script.respond(3, next)).isEqualTo(response.initial());
                                assertThat(script.respond(3, state(competency, competency)))
                                        .isEqualTo(response.followUp())
                                        .doesNotContain(script.secondAnswer());
                            });
                });
    }

    private InterviewAgentState state(String previous, String active) {
        return new InterviewAgentState(
                "v6",
                "test",
                List.of(),
                active,
                List.of(new InterviewAgentState.Evaluation(1, previous, null)));
    }
}
