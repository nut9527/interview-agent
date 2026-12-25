package cn.edu.whu.zhizhida.interview;

import static org.assertj.core.api.Assertions.*;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.ObjectNode;

class InterviewDecisionContractTest {
    private final JsonMapper json = new JsonMapper();
    private final String action =
            "{\"version\":\"phased-v2\",\"phase\":\"ACTION\",\"action\":\"COMPLETE\",\"reason\":\"材料充分\"}";
    private final String result =
            "{\"version\":\"phased-v2\",\"phase\":\"FINAL\",\"result\":{\"question\":\"问题\"}}";

    @Test
    void actionRepairNamesRequiredCheckFieldsAndShowsAnEmptyNextAction() {
        assertThat(InterviewDecisionContract.ACTION_REPAIR.formatted("证据检查字段不完整"))
                .contains(
                        "证据检查字段不完整",
                        "dimension",
                        "claim",
                        "status",
                        "evidence",
                        "SUPPORTED",
                        "\"nextAction\":\"\"");
    }

    @Test
    void phasesCannotBeInterchangedAndPublicPayloadKeepsItsOriginalShape() {
        assertThat(
                        InterviewDecisionContract.parse(json, action, "ACTION")
                                .path("action")
                                .asString())
                .isEqualTo("COMPLETE");
        assertThat(InterviewDecisionContract.parse(json, result, "FINAL"))
                .isEqualTo(json.readTree("{\"question\":\"问题\"}"));
        assertThatThrownBy(() -> InterviewDecisionContract.parse(json, result, "ACTION"))
                .isInstanceOf(InterviewReviewRejected.class);
        assertThatThrownBy(() -> InterviewDecisionContract.parse(json, action, "FINAL"))
                .isInstanceOf(InterviewReviewRejected.class);
    }

    @ParameterizedTest
    @ValueSource(
            strings = {
                "{}",
                "null",
                "[]",
                "{broken",
                "{} {}",
                "{\"version\":\"phased-v2\",\"phase\":\"FINAL\",\"result\":null}",
                "{\"version\":\"phased-v2\",\"phase\":\"FINAL\",\"result\":{},\"action\":\"COMPLETE\"}",
                "{\"version\":\"future\",\"phase\":\"FINAL\",\"result\":{}}"
            })
    void malformedOrUnknownFinalEnvelopesAreRejected(String value) {
        assertThatThrownBy(() -> InterviewDecisionContract.parse(json, value, "FINAL"))
                .isInstanceOf(InterviewReviewRejected.class);
    }

    @Test
    void successfulSearchCannotExcuseDuplicateOrRenamedFinalFields() throws IOException {
        var dir = Path.of("../docs/evidence/tool-choice/active/first-attempt");
        var responses = Files.readAllLines(dir.resolve("candidates.jsonl"));
        var claims =
                json.readTree(Files.readString(dir.resolve("turns.jsonl"))).path("approvedClaims");
        String duplicate = json.readTree(responses.get(2)).at("/choices/0/content").asString();
        assertThat(duplicate).containsSubsequence("\"nextQuestion\"", "\"nextQuestion\"");
        assertThatThrownBy(() -> InterviewDecisionContract.parse(json, duplicate, "FINAL"))
                .isInstanceOf(InterviewReviewRejected.class);

        String repaired = json.readTree(responses.get(3)).at("/choices/0/content").asString();
        var body = InterviewDecisionContract.parse(json, repaired, "FINAL");
        assertThat(body.propertyNames())
                .contains("nextQuestion", "nextQuestionDup", "nextQuestionNote");
        assertThatThrownBy(() -> InterviewClaimBinding.expand(body, claims))
                .isInstanceOf(InterviewReviewRejected.class);
        var allowed = (ObjectNode) body.deepCopy();
        allowed.remove(List.of("nextQuestionDup", "nextQuestionNote"));
        InterviewClaimBinding.expand(allowed, claims);
        assertThat(allowed.at("/assessment/detail/items").size()).isEqualTo(2);
    }

    @Test
    void canonicalizesOnlyAnUnambiguousSparseAssessmentBesideTheFinalResult() {
        var assessment =
                "{\"detail\":{\"protocolVersion\":\"sparse-six-dimensions-v1\",\"items\":[]}}";
        var draft =
                "{\"version\":\"phased-v2\",\"phase\":\"FINAL\",\"result\":{},\"assessment\":"
                        + assessment
                        + "}";
        assertThat(InterviewDecisionContract.parse(json, draft, "FINAL").path("assessment"))
                .isEqualTo(json.readTree(assessment));
        var duplicate = draft.replace("\"result\":{}", "\"result\":{\"assessment\":null}");
        assertThatThrownBy(() -> InterviewDecisionContract.parse(json, duplicate, "FINAL"))
                .isInstanceOf(InterviewReviewRejected.class);
        assertThatThrownBy(
                        () ->
                                InterviewDecisionContract.parse(
                                        json,
                                        draft.replace(
                                                "\"assessment\":",
                                                "\"assessment\":null,\"assessment\":"),
                                        "FINAL"))
                .isInstanceOf(InterviewReviewRejected.class);
        assertThatThrownBy(
                        () ->
                                InterviewDecisionContract.parse(
                                        json,
                                        draft.replace(
                                                "sparse-six-dimensions-v1", "six-dimensions-v1"),
                                        "FINAL"))
                .isInstanceOf(InterviewReviewRejected.class);
    }

    @Test
    void unknownActionsCoercedReasonsAndUnboundedExplanationsAreRejected() {
        for (String value :
                new String[] {
                    action.replace("COMPLETE", "ASK_USER"),
                    action.replace("\"材料充分\"", "1"),
                    action.replace("材料充分", " "),
                    action.replace("材料充分", "x".repeat(241)),
                    action.replace("\"ACTION\",", "\"ACTION\",\"assessment\":{},")
                })
            assertThatThrownBy(() -> InterviewDecisionContract.parse(json, value, "ACTION"))
                    .isInstanceOf(InterviewReviewRejected.class);
    }
}
