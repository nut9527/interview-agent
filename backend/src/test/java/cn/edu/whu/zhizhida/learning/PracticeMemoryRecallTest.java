package cn.edu.whu.zhizhida.learning;

import static org.assertj.core.api.Assertions.assertThat;

import cn.edu.whu.zhizhida.evaluation.api.AssessmentResult;
import cn.edu.whu.zhizhida.learning.api.LearningMemory.Fact;
import cn.edu.whu.zhizhida.learning.api.LearningMemory.Observation;
import cn.edu.whu.zhizhida.learning.api.PracticeEvidenceSource.*;
import cn.edu.whu.zhizhida.learning.api.PracticeMemoryAccess;
import java.time.Instant;
import java.util.*;
import org.junit.jupiter.api.Test;

class PracticeMemoryRecallTest {
    private static final Instant NOW = Instant.parse("2026-01-20T00:00:00Z");

    @Test
    void aBusyCompetencyCannotCrowdOtherCompetenciesOutOfTheContext() {
        var rows = new ArrayList<Observation>();
        for (int i = 0; i < 30; i++)
            rows.add(row("storage-" + i, "storage", "explanation", "session-" + i, 1, i));
        rows.add(row("concurrency", "concurrency", "explanation", "older", 1, 100));
        rows.add(row("reliability", "reliability", "explanation", "older", 1, 100));
        var selected = PracticeMemoryRecall.select(rows, 20);
        assertThat(selected).hasSize(20);
        assertThat(selected.subList(0, 3))
                .extracting(Observation::competencyId)
                .containsExactly("concurrency", "reliability", "storage");
    }

    @Test
    void repeatedRoundsDoNotDisplaceEarlierSessionsOrOtherDimensions() {
        var rows = new ArrayList<Observation>();
        for (int round = 1; round <= 12; round++)
            rows.add(row("round-" + round, "storage", "explanation", "latest", round, 0));
        rows.add(row("earlier", "storage", "explanation", "previous", 1, 100));
        rows.add(row("responsibility", "storage", "responsibility", "latest", 1, 10));
        assertThat(PracticeMemoryRecall.select(rows, 20))
                .extracting(Observation::id)
                .containsExactly("round-12", "responsibility", "earlier");
    }

    @Test
    void selectionIsStableAcrossDatabaseOrderAndKeepsRubricsSeparate() {
        var a = row("a", "storage", "explanation", "same", 1, 0);
        var b =
                new Observation(
                        "b",
                        "same",
                        "v1",
                        1,
                        "storage",
                        "explanation",
                        "behavioral-six-v1",
                        "real",
                        "ACTIVE",
                        1,
                        null,
                        null,
                        NOW);
        assertThat(PracticeMemoryRecall.select(List.of(a, b), 20))
                .containsExactlyElementsOf(PracticeMemoryRecall.select(List.of(b, a), 20));
        assertThat(PracticeMemoryRecall.select(List.of(a, b), 20)).hasSize(2);
        assertThat(PracticeMemoryRecall.select(List.of(), 20)).isEmpty();
        assertThat(PracticeMemoryRecall.select(List.of(a), 0)).isEmpty();
    }

    @Test
    void checkpointsBeforePairedRecallRemainReadableWithoutNewFields() {
        var json = new tools.jackson.databind.json.JsonMapper();
        var old =
                json.readTree(
                        """
{"version":"practice-memory-v1","executionMode":"mock","since":"2026-01-20T00:00:00Z",
 "competencies":["storage"],"references":[{"id":"x","revision":1,
 "sourceSessionId":"first","sourceVersion":"v1"}]}
""");
        var selection = json.treeToValue(old, PracticeMemoryAccess.Selection.class);
        assertThat(selection.pair()).isNull();
        assertThat(selection.available()).isTrue();
        assertThat(json.valueToTree(selection).has("pair")).isFalse();
    }

    @Test
    void retryWithoutItsOriginalTopicCannotLeakBackAsAnOrdinaryRecentObservation() {
        var repeated = context("project", new Retry("source", 1, "storage", "original"));
        var retry = new Snapshot(new SourceRef(1, "retry", "v1"), List.of(), repeated);
        var active = context("project", null);
        var original = new Snapshot(new SourceRef(1, "source", "v1"), List.of(), active);
        var other = new Context("project", "CONCURRENCY", null, Map.of(), Map.of(), List.of());
        var locked = Map.of("source", original, "retry", retry);
        assertThat(PracticeMemoryRecall.applicable(active, retry, locked)).isTrue();
        assertThat(PracticeMemoryRecall.applicable(other, retry, locked)).isFalse();
        assertThat(PracticeMemoryRecall.applicable(active, retry, Map.of())).isFalse();
    }

    @Test
    void onlyVerifiedRetryLinksCanBringBackAStillRelevantGap() {
        var gap = example(false);
        var retry = example(true);
        var link = new Retry("source", 1, "storage", "original");
        var original = context("project", null);
        var repeated = context("project", link);
        var match = match(original, repeated, original);
        assertThat(match.pair().relation()).isEqualTo("NEW_SELF_REPORT");
        var recent =
                List.of(
                        row("new", "storage", "explanation", "recent", 3, 0),
                        row("duplicate", "storage", "explanation", "source", 3, 0));
        assertThat(PracticeMemoryRecall.select(recent, match, 3))
                .extracting(Observation::id)
                .containsExactly(gap.id(), retry.id(), "new");
        assertThat(match(original, original, original)).isNull();
        assertThat(match(original, repeated, context("different-project", null))).isNull();
        assertThat(match(original, context("other", link), original)).isNull();
        assertThat(
                        match(
                                original,
                                context("project", new Retry("source", 2, "storage", "original")),
                                original))
                .isNull();
        assertThat(
                        match(
                                original,
                                context("project", new Retry("source", 1, "storage", "edited")),
                                original))
                .isNull();
        assertThat(
                        match(
                                original,
                                context("project", new Retry("source", 1, "tradeoffs", "original")),
                                original))
                .isNull();
        var changedAnswer =
                new Context("project", "", link, Map.of(), Map.of(1, "different"), List.of());
        assertThat(match(original, changedAnswer, original)).isNull();
    }

    @Test
    void factTypeSubjectAndConditionMustMatchAndAChangedValueIsDisputed() {
        var link = new Retry("source", 1, "storage", "original");
        var open = new Target(1, "FACT_ORDER", "same-scope", "UNKNOWN", "OPEN", "未说明", true);
        var after = new Target(1, "FACT_ORDER", "same-scope", "AFTER", "CLARIFIED", "提交后确认", true);
        var before =
                new Target(1, "FACT_ORDER", "same-scope", "BEFORE", "CLARIFIED", "提交前确认", true);
        var threshold =
                new Target(1, "FACT_BOUNDARY", "same-scope", "AFTER", "CLARIFIED", "提交后确认", true);
        var changedScope =
                new Target(1, "FACT_ORDER", "other-scope", "AFTER", "CLARIFIED", "提交后确认", true);
        var gap = context("project", null, open);
        var clear = context("project", link, after);
        var pair = match(gap, clear, gap).pair();
        assertThat(pair.target()).isEqualTo("FACT_ORDER");
        assertThat(pair.relation()).isEqualTo("CLARIFICATION_CANDIDATE");
        assertThat(match(context("project", null, before), clear, gap).pair().relation())
                .isEqualTo("DISPUTED");
        assertThat(match(context("project", null, after), clear, gap)).isNull();
        assertThat(match(gap, context("project", link, threshold), gap)).isNull();
        assertThat(match(gap, context("project", link, changedScope), gap)).isNull();
        assertThat(match(gap, context("project", link, before), gap)).isNull(); // 未命中复练引文
        assertThat(match(gap, clear, context("project", null, changedScope))).isNull();
        assertThat(match(gap, context("project", link), gap)).isNull();
    }

    private PracticeMemoryRecall.Match match(Context original, Context repeated, Context active) {
        var gap = example(false);
        var retry = example(true);
        var sources =
                Map.of(
                        "source",
                        new Snapshot(
                                new SourceRef(1, "source", "v1"), List.of(gap.fact()), original),
                        "retry",
                        new Snapshot(
                                new SourceRef(1, "retry", "v1"), List.of(retry.fact()), repeated));
        return PracticeMemoryRecall.best(List.of(retry, gap), sources, active);
    }

    private Context context(String materials, Retry link, Target... targets) {
        return new Context(
                materials,
                link == null ? "DATABASE" : "",
                link,
                Map.of(1, "original"),
                Map.of(1, "answer"),
                List.of(targets));
    }

    private Observation example(boolean retry) {
        var cited =
                new AssessmentResult.Evidence(
                        "quote",
                        1,
                        "ANSWER_SELF_REPORT",
                        "retry:answer:1",
                        "answer",
                        "answer",
                        AssessmentResult.Normalization.RAW_UTF16,
                        0,
                        5,
                        "提交后确认",
                        NOW,
                        AssessmentResult.Validity.VALID);
        var claim =
                new AssessmentResult.Claim(
                        "claim",
                        "说明确认动作",
                        retry ? List.of("quote") : List.of(),
                        retry
                                ? AssessmentResult.ClaimStatus.SUPPORTED
                                : AssessmentResult.ClaimStatus.INSUFFICIENT,
                        "MODEL_PROPOSED",
                        "待复核");
        var fact =
                new Fact(
                        1,
                        "storage",
                        "explanation",
                        "qualitative-v1",
                        "real",
                        retry
                                ? AssessmentResult.Observation.OBSERVED
                                : AssessmentResult.Observation.NOT_OBSERVED,
                        claim,
                        retry ? List.of(cited) : List.of());
        return new Observation(
                retry ? "newer" : "gap",
                retry ? "retry" : "source",
                "v1",
                1,
                "storage",
                "explanation",
                "qualitative-v1",
                "real",
                "ACTIVE",
                1,
                fact,
                null,
                NOW.minusSeconds(retry ? 60 : 120));
    }

    static Observation row(
            String id,
            String competency,
            String dimension,
            String session,
            int round,
            int ageSeconds) {
        return new Observation(
                id,
                session,
                "v1",
                round,
                competency,
                dimension,
                "qualitative-v1",
                "real",
                "ACTIVE",
                1,
                null,
                null,
                NOW.minusSeconds(ageSeconds));
    }
}
