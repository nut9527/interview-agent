package cn.edu.whu.zhizhida.interview.execution;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.catchThrowableOfType;
import static org.mockito.Mockito.mock;

import cn.edu.whu.zhizhida.common.Sha256;
import cn.edu.whu.zhizhida.interview.InterviewAssessmentSources;
import cn.edu.whu.zhizhida.interview.InterviewClaimBinding;
import cn.edu.whu.zhizhida.interview.InterviewDecisionContract;
import cn.edu.whu.zhizhida.interview.InterviewReviewRejected;
import cn.edu.whu.zhizhida.interview.api.InterviewSession.InterviewTurn;
import cn.edu.whu.zhizhida.interview.api.InterviewTraining;
import cn.edu.whu.zhizhida.interview.api.KnowledgeSnapshot;
import cn.edu.whu.zhizhida.knowledge.KnowledgeService;
import cn.edu.whu.zhizhida.knowledge.TrainingKnowledgeCatalog;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.ObjectNode;

/**
 * Replay the two archived ACTION responses against the original answer and verified prefetch
 * receipt.
 */
class PrefetchActionReplayTest {
    private static final Path FIXTURES = Path.of("../docs/evidence/tool-choice");
    private final JsonMapper json = new JsonMapper();
    private List<JsonNode> candidates;
    private InterviewClaimBinding binding;
    private Map<String, EvidenceReview.Source> sources;

    @BeforeEach
    void restoreEvidenceDirectory() throws IOException {
        var input = json.readTree(Files.readString(FIXTURES.resolve("development-v1.json")));
        String answer =
                json.readTree(Files.readString(FIXTURES.resolve("probe-v1.json")))
                        .path("answer")
                        .asString();
        var run = json.readTree(Files.readString(FIXTURES.resolve("prefetch/turns.jsonl")));
        var receipt =
                json.treeToValue(
                        run.at("/receipts/0/result/references/0"),
                        KnowledgeSnapshot.Reference.class);
        String text = input.path("text").asString();
        var snapshot =
                new KnowledgeSnapshot(
                        receipt.id(),
                        input.path("title").asString(),
                        "synthetic",
                        receipt.version(),
                        Sha256.hex(text),
                        text,
                        List.of());
        var training =
                new InterviewTraining(
                        InterviewTraining.Topic.CONCURRENCY, null, null, List.of(snapshot));
        var verified =
                new TrainingKnowledgeCatalog(mock(KnowledgeService.class))
                        .verifiedExcerpts(training.knowledge(), List.of(receipt));
        assertThat(verified).containsExactly(receipt);

        var turns =
                List.of(
                        new InterviewTurn("interviewer", input.path("question").asString()),
                        new InterviewTurn("user", answer));
        binding =
                new InterviewClaimBinding(
                        turns,
                        InterviewAssessmentSources.references(1, training, verified),
                        json.createObjectNode());
        assertThat(binding.directory()).isEqualTo(run.path("directory"));
        sources = EvidenceReview.references(1, training, verified);
        sources.put("answer-1", new EvidenceReview.Source(answer, false));

        candidates =
                Files.readAllLines(FIXTURES.resolve("prefetch/candidates.jsonl")).stream()
                        .map(json::readTree)
                        .toList();
        assertThat(candidates).hasSize(2);
        for (int i = 0; i < candidates.size(); i++)
            assertThat(candidates.get(i).path("attemptId"))
                    .isEqualTo(run.path("attempts").path(i).path("attempt_id"));
    }

    private JsonNode action(int attempt) {
        String content = candidates.get(attempt).at("/choices/0/content").asString();
        return InterviewDecisionContract.parse(json, content, "ACTION");
    }

    @ParameterizedTest
    @CsvSource({"0, TECHNICAL_CORRECTNESS", "1, EVIDENCE_SUFFICIENCY"})
    void originalAndRepairBindAllQuotesBeforeRejectingTheFirstDuplicate(
            int attempt, String dimension) {
        var original = action(attempt);
        var proposal = binding.prepare(original);
        assertThat(proposal.action().path("checks").size())
                .isEqualTo(original.path("checks").size());
        var rejection =
                catchThrowableOfType(
                        InterviewReviewRejected.class,
                        () -> EvidenceReview.validate(proposal.action(), sources, false));
        assertThat(rejection).isNotNull();
        var feedback = json.readTree(rejection.repairFeedback());
        assertThat(feedback.path("code").asString()).isEqualTo("SEMANTIC_MISMATCH");
        assertThat(feedback.path("path").asString()).isEqualTo("checks");
        assertThat(feedback.path("constraint").asString())
                .contains(dimension, "checks[0]", "checks[1]", "只保留一项");
        assertThat(rejection.repairFeedback()).doesNotContain(original.path("reason").asString());
        for (var check : original.path("checks")) {
            assertThat(rejection.repairFeedback()).doesNotContain(check.path("claim").asString());
            for (var citation : check.path("evidence"))
                assertThat(rejection.repairFeedback())
                        .doesNotContain(citation.path("quote").asString());
        }
    }

    @ParameterizedTest
    @CsvSource({"0, 1", "1, 3"})
    void aSingleReplayWindowContradictionNeedsItsExactNightRule(int attempt, int index) {
        // Derived control only. Neither archived response was accepted or produced a FINAL.
        var single = (ObjectNode) action(attempt);
        var window = single.path("checks").path(index);
        single.putArray("checks").add(window);
        var proposal = binding.prepare(single);
        EvidenceReview.validate(proposal.action(), sources, false);
        var cp = json.createObjectNode();
        assertThat(EvidenceReview.apply(cp, proposal.action())).isFalse();
        var claim = proposal.claims().path("C1");
        assertThat(claim.path("claimStatus").asString()).isEqualTo("CONTRADICTED");
        assertThat(claim.path("majorCorrection").asBoolean()).isTrue();
        assertThat(claim.at("/citations/0/relation").asString()).isEqualTo("SELF_REPORT");
        assertThat(claim.at("/citations/1/relation").asString()).isEqualTo("COUNTEREVIDENCE");
        assertThat(claim.at("/citations/1/anchorId"))
                .isEqualTo(binding.directory().at("/E2/anchorId"));
        assertThat(claim.at("/citations/1/quote").asString()).contains("47 分钟", "PENDING_AUDIT");
        var result = json.createObjectNode();
        result.putArray("claimIds").add("C1");
        InterviewClaimBinding.expand(result, proposal.claims());
        EvidenceReview.validateFinal(result, cp.path("evidenceReview"), sources);

        // E3 is an authorized day excerpt but does not contain the night rule quoted from E2.
        ((ObjectNode) single.at("/checks/0/evidence/1")).put("evidenceId", "E3");
        var rejection =
                catchThrowableOfType(InterviewReviewRejected.class, () -> binding.prepare(single));
        assertThat(rejection).isNotNull();
        assertThat(rejection.repairFeedback())
                .contains("evidenceId", "quote")
                .doesNotContain("PENDING_AUDIT");
    }
}
