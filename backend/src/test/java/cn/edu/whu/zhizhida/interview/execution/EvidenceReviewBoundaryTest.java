package cn.edu.whu.zhizhida.interview.execution;

import static org.assertj.core.api.Assertions.*;

import cn.edu.whu.zhizhida.interview.InterviewReviewRejected;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.ObjectNode;

class EvidenceReviewBoundaryTest {
    private final JsonMapper json = new JsonMapper();
    private final Map<String, EvidenceReview.Source> sources =
            Map.of(
                    "answer-1", new EvidenceReview.Source("先确认后提交", false),
                    "doc", new EvidenceReview.Source("先提交后确认", true));

    private ObjectNode check() {
        var item =
                json.createObjectNode()
                        .put("dimension", "TECHNICAL_CORRECTNESS")
                        .put("claim", "事务先提交")
                        .put("status", "INSUFFICIENT")
                        .put("nextAction", "");
        item.putArray("evidence");
        return item;
    }

    private ObjectNode action() {
        var result = json.createObjectNode().put("action", "COMPLETE");
        result.putArray("checks").add(check());
        return result;
    }

    private void reject(ObjectNode action) {
        assertThatThrownBy(() -> EvidenceReview.validate(action, sources, false))
                .isInstanceOf(InterviewReviewRejected.class);
    }

    @Test
    void duplicateCompactionNeverConcealsMalformedOrEvidencedChecks() {
        var valid = action();
        valid.withArray("checks").add(check()).add(check().put("dimension", "RESPONSIBILITY"));
        var reduced = EvidenceReview.compactUnresolved(valid);
        assertThat(reduced.path("checks").size()).isEqualTo(2);
        assertThat(valid.path("checks").size()).isEqualTo(3);
        var evidence = check();
        evidence.withArray("evidence").addObject().put("quote", "先确认").put("sourceId", "answer-1");
        for (var bad :
                List.of(
                        check().put("extra", "x"),
                        check().put("claim", false),
                        check().put("claim", " "),
                        check().put("claim", "字".repeat(241)),
                        check().put("nextAction", false),
                        check().put("nextAction", "字".repeat(241)),
                        check().put("evidence", "doc"),
                        evidence)) {
            var duplicate = action();
            duplicate.withArray("checks").add(bad);
            var retained = EvidenceReview.compactUnresolved(duplicate);
            assertThat(retained.path("checks").size()).isEqualTo(2);
            reject((ObjectNode) retained);
            var single = action();
            single.putArray("checks").add(bad);
            if (bad == evidence) EvidenceReview.validate(single, sources, false);
            else reject(single);
        }
        var excessive = action();
        while (excessive.path("checks").size() < 7) excessive.withArray("checks").add(check());
        assertThat(EvidenceReview.compactUnresolved(excessive)).isSameAs(excessive);
        reject(excessive);
        var malformed = action().put("checks", 42);
        assertThat(EvidenceReview.compactUnresolved(malformed)).isSameAs(malformed);
        reject(malformed);
        var scalar = action();
        scalar.putArray("checks").add(1);
        reject(scalar);
    }

    @Test
    void reviseRequiresActionableGapAndStructurallyBoundCitations() {
        var revise = action().put("action", "REVISE");
        reject(revise);
        var empty = revise.deepCopy();
        empty.putArray("checks");
        assertThatThrownBy(() -> EvidenceReview.validate(empty, sources, true))
                .isInstanceOf(InterviewReviewRejected.class);
        var item = (ObjectNode) revise.at("/checks/0");
        item.put("nextAction", "核对事务顺序").put("status", "SUPPORTED");
        var evidence = item.withArray("evidence");
        evidence.addObject().put("sourceId", "doc").put("quote", "先提交");
        reject(revise);
        item.put("status", "CONTRADICTED");
        EvidenceReview.validate(revise, sources, false);
        evidence.add("doc");
        reject(revise);
        evidence.remove(1);
        evidence.addObject().put("sourceId", "doc");
        reject(revise);
        evidence.remove(1);
        for (int i = 0; i < 3; i++) evidence.add(evidence.get(0).deepCopy());
        reject(revise);
    }

    @Test
    void contrastCannotBorrowLaterAnswersOrInventMissingRule() {
        var conflict = action();
        var item = (ObjectNode) conflict.at("/checks/0");
        item.put("status", "CONTRADICTED");
        var contrast = item.putObject("contrast").put("answer", "先确认").put("rule", "先提交");
        var cites = item.withArray("evidence");
        cites.addObject().put("sourceId", "doc").put("quote", "先提交");
        assertThatThrownBy(() -> EvidenceReview.verifyContrasts(conflict))
                .isInstanceOf(InterviewReviewRejected.class);
        cites.remove(0);
        cites.addObject().put("sourceId", "answer-1").put("quote", "先确认");
        assertThatThrownBy(() -> EvidenceReview.verifyContrasts(conflict))
                .isInstanceOf(InterviewReviewRejected.class);
        cites.addObject().put("sourceId", "answer-2").put("quote", "先重试");
        cites.addObject().put("sourceId", "doc").put("quote", "先提交");
        for (var invalid :
                List.of(
                        contrast.deepCopy().put("other", 0),
                        contrast.deepCopy().put("answer", "先重试"),
                        contrast.deepCopy().put("rule", " "),
                        contrast.deepCopy().put("rule", 1),
                        contrast.deepCopy().put("rule", "规".repeat(81)))) {
            item.set("contrast", invalid);
            assertThatThrownBy(() -> EvidenceReview.verifyContrasts(conflict))
                    .isInstanceOf(InterviewReviewRejected.class);
        }
        item.set("contrast", contrast);
        EvidenceReview.verifyContrasts(conflict);
        assertThat(item.has("contrast")).isFalse();
        assertThat(cites.size()).isEqualTo(3);
    }

    @Test
    void neitherUncheckedNorStaleReferenceCanJustifyMajorCorrection() {
        var result = json.createObjectNode();
        var item =
                result.putObject("assessment")
                        .putObject("detail")
                        .putArray("items")
                        .addObject()
                        .put("claimStatus", "CONTRADICTED")
                        .put("dimension", "UNKNOWN")
                        .put("majorCorrection", true);
        var checks = json.createArrayNode();
        assertThatThrownBy(() -> EvidenceReview.validateFinal(result, checks, sources))
                .isInstanceOf(InterviewReviewRejected.class);
        var check = check().put("dimension", "UNKNOWN");
        checks.add(check);
        assertThatThrownBy(() -> EvidenceReview.validateFinal(result, checks, sources))
                .isInstanceOf(InterviewReviewRejected.class);
        item.put("dimension", "TECHNICAL_CORRECTNESS").put("claimStatus", "DISPUTED");
        assertThatThrownBy(() -> EvidenceReview.validateFinal(result, checks, sources))
                .isInstanceOf(InterviewReviewRejected.class);
        check.put("dimension", "TECHNICAL_CORRECTNESS").put("status", "SUPPORTED");
        assertThatThrownBy(() -> EvidenceReview.validateFinal(result, checks, sources))
                .isInstanceOf(InterviewReviewRejected.class);
        item.put("claimStatus", "CONTRADICTED");
        check.put("status", "CONTRADICTED");
        var cite = check.withArray("evidence").addObject().put("quote", "先确认");
        for (String source : List.of("missing", "answer-1", "doc")) {
            cite.put("sourceId", source);
            assertThatThrownBy(() -> EvidenceReview.validateFinal(result, checks, sources))
                    .isInstanceOf(InterviewReviewRejected.class);
        }
        cite.put("quote", "先提交");
        assertThatCode(() -> EvidenceReview.validateFinal(result, checks, sources))
                .doesNotThrowAnyException();
    }
}
