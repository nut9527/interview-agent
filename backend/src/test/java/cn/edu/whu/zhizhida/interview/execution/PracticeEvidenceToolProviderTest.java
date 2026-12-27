package cn.edu.whu.zhizhida.interview.execution;

import static org.assertj.core.api.Assertions.assertThat;

import cn.edu.whu.zhizhida.common.execution.ToolRegistry;
import cn.edu.whu.zhizhida.evaluation.api.AssessmentResult;
import cn.edu.whu.zhizhida.learning.api.LearningMemory;
import cn.edu.whu.zhizhida.learning.api.PracticeMemoryAccess;
import java.time.Instant;
import java.util.List;
import java.util.Set;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.ObjectNode;

class PracticeEvidenceToolProviderTest {
    final JsonMapper json = new JsonMapper();

    @Test
    void progressComparesDistinctSessionsAndDoesNotAssumeRecallOrderIsChronological() {
        var older = observation("older", "session-1", 1, Instant.parse("2026-01-01T00:00:00Z"));
        var latest = observation("latest", "session-2", 3, Instant.parse("2026-02-01T00:00:00Z"));
        var earlierRound = observation("round-2", "session-2", 2, latest.createdAt());
        var selection =
                new PracticeMemoryAccess.Selection(
                        PracticeMemoryAccess.VERSION,
                        "real",
                        Instant.EPOCH,
                        List.of("storage"),
                        List.of(
                                new PracticeMemoryAccess.Reference(
                                        latest.id(),
                                        1,
                                        latest.sourceSessionId(),
                                        latest.sourceVersion())));
        var context =
                new InterviewToolProvider.Context(
                        List.of(),
                        List.of(),
                        List.of(),
                        selection,
                        List.of(older, earlierRound, latest));
        var registry = new ToolRegistry<>(new PracticeEvidenceToolProvider(json).tools());
        var args = json.createObjectNode().put("competencyId", "storage").put("limit", 5);
        var result =
                registry.execute(
                                "get_learning_progress",
                                args,
                                Set.of(InterviewToolProvider.MEMORY_SCOPE),
                                context)
                        .payload();
        var group = result.path("items").get(0);
        assertThat(group.path("latestObservationId").asString()).isEqualTo("latest");
        assertThat(group.path("latest").path("sourceRound").asInt()).isEqualTo(3);
        assertThat(group.path("previous").path("observationId").asString()).isEqualTo("older");
        assertThat(result.toString()).doesNotContain("不要传回的正文");
        assertThat(result.path("truncated").asBoolean()).isFalse();
    }

    @Test
    void detailsReserveTwoPlacesForThePairBeforeAnyMoreRecentObservation() {
        var gap = observation("gap", "first", 1, Instant.EPOCH);
        var retry = observation("retry", "second", 1, Instant.EPOCH.plusSeconds(10));
        var newer = observation("ordinary", "third", 1, Instant.EPOCH.plusSeconds(20));
        var result = details(List.of(newer, retry, gap), 2);
        assertThat(result.path("pair").path("status").asString()).isEqualTo("COMPLETE");
        assertThat(result.at("/pair/followUp").asString()).contains("中性核对", "不预设");
        assertThat(result.path("items").size()).isEqualTo(2);
        assertThat(result.path("items").get(0).path("id").asString()).isEqualTo("gap");
        assertThat(result.path("items").get(1).path("id").asString()).isEqualTo("retry");
        assertThat(result.path("truncated").asBoolean()).isTrue();
        assertThat(result.toString()).hasSizeLessThanOrEqualTo(6000).doesNotContain("ordinary");
        var one = details(List.of(gap, newer, retry), 1);
        assertThat(one.path("pair").path("status").asString()).isEqualTo("INCOMPLETE");
        assertThat(one.path("pair").has("link")).isFalse();
        assertThat(one.path("pair").has("followUp")).isFalse();
        assertThat(one.path("items").get(0).path("id").asString()).isEqualTo("retry");
        assertThat(one.path("truncated").asBoolean()).isTrue();
    }

    @Test
    void oversizedSidesAreOmittedWholeEvenWhenTheItemLimitAllowsBoth() {
        var gap = observation("gap", "大".repeat(6000), 1, Instant.EPOCH);
        var retry = observation("retry", "second", 1, Instant.EPOCH.plusSeconds(1));
        var result = details(List.of(gap, retry), 5);
        assertThat(result.path("pair").path("status").asString()).isEqualTo("INCOMPLETE");
        assertThat(result.toString()).hasSizeLessThanOrEqualTo(6000).doesNotContain("大大大");
        assertThat(result.path("items").size()).isEqualTo(1);
        assertThat(result.path("items").get(0).path("id").asString()).isEqualTo("retry");
        var huge = observation("retry", "😀".repeat(3100), 1, Instant.EPOCH.plusSeconds(1));
        var none = details(List.of(gap, huge), 5);
        assertThat(none.path("status").asString()).isEqualTo("INSUFFICIENT");
        assertThat(none.path("pair").path("status").asString()).isEqualTo("INCOMPLETE");
        assertThat(none.path("items").isEmpty()).isTrue();
        assertThat(none.toString()).hasSizeLessThanOrEqualTo(6000);
    }

    @Test
    void frozenPairRequiresBothOriginalDetailsAndMatchingRelation() {
        var rows =
                List.of(
                        observation("gap", "first", 1, Instant.EPOCH),
                        observation("retry", "second", 1, Instant.EPOCH.plusSeconds(1)));
        var selection = selection(rows);
        var details = details(rows, 2);
        JsonNode expected = json.valueToTree(selection.pair());
        String name = "find_practice_evidence";
        assertThat(PracticeEvidenceToolProvider.verifiedPair(json, selection, name, details))
                .isEqualTo(expected);
        assertThat(
                        PracticeEvidenceToolProvider.verifiedPair(
                                json, selection, name, details(rows, 1)))
                .isNull();
        assertThat(
                        PracticeEvidenceToolProvider.verifiedPair(
                                json, selection, "get_learning_progress", details))
                .isNull();
        var wrong = details.deepCopy();
        ((ObjectNode) wrong.at("/pair/link")).put("relation", "CLARIFICATION_CANDIDATE");
        assertThat(PracticeEvidenceToolProvider.verifiedPair(json, selection, name, wrong))
                .isNull();
        ((ObjectNode) details.at("/items/0")).put("id", "retry");
        assertThat(PracticeEvidenceToolProvider.verifiedPair(json, selection, name, details))
                .isNull();
    }

    @Test
    void aTightReceiptKeepsBothQuotesBeforeAnyExtraGuidance() {
        var retry = observation("retry", "second", 1, Instant.EPOCH.plusSeconds(1));
        var gap = observation("gap", "x", 1, Instant.EPOCH);
        var current = details(List.of(gap, retry), 2);
        ((ObjectNode) current.path("pair")).remove("followUp");
        int padding = 5960 - current.toString().length();
        var padded = observation("gap", "x".repeat(1 + padding), 1, Instant.EPOCH);
        var tight = details(List.of(padded, retry), 2);
        assertThat(tight.at("/pair/status").asString()).isEqualTo("COMPLETE");
        assertThat(tight.path("items").size()).isEqualTo(2);
        assertThat(tight.path("pair").has("followUp")).isFalse();
        assertThat(tight.toString()).hasSizeLessThanOrEqualTo(6000);
    }

    private PracticeMemoryAccess.Selection selection(List<LearningMemory.Observation> rows) {
        var refs =
                rows.stream()
                        .map(
                                row ->
                                        new PracticeMemoryAccess.Reference(
                                                row.id(),
                                                1,
                                                row.sourceSessionId(),
                                                row.sourceVersion()))
                        .toList();
        return new PracticeMemoryAccess.Selection(
                PracticeMemoryAccess.PAIRED_VERSION,
                "real",
                Instant.EPOCH,
                List.of("storage"),
                refs,
                new PracticeMemoryAccess.Pair("gap", "retry", "FACT_ORDER", "DISPUTED"));
    }

    private JsonNode details(List<LearningMemory.Observation> rows, int limit) {
        var selection = selection(rows);
        var context =
                new InterviewToolProvider.Context(List.of(), List.of(), List.of(), selection, rows);
        var registry = new ToolRegistry<>(new PracticeEvidenceToolProvider(json).tools());
        var args = json.createObjectNode().put("competencyId", "storage").put("limit", limit);
        return registry.execute(
                        "find_practice_evidence",
                        args,
                        Set.of(InterviewToolProvider.MEMORY_SCOPE),
                        context)
                .payload();
    }

    private LearningMemory.Observation observation(
            String id, String session, int round, Instant at) {
        var claim =
                new AssessmentResult.Claim(
                        "claim",
                        "不要传回的正文",
                        List.of(),
                        AssessmentResult.ClaimStatus.INSUFFICIENT,
                        "",
                        "待复核");
        var fact =
                new LearningMemory.Fact(
                        round,
                        "storage",
                        "RESPONSIBILITY",
                        "qualitative-v1",
                        "real",
                        AssessmentResult.Observation.NOT_OBSERVED,
                        claim,
                        List.of());
        return new LearningMemory.Observation(
                id,
                session,
                "v1",
                round,
                "storage",
                "RESPONSIBILITY",
                "qualitative-v1",
                "real",
                "ACTIVE",
                1,
                fact,
                null,
                at);
    }
}
