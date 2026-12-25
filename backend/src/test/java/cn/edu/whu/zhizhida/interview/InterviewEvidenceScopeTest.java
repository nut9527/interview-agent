package cn.edu.whu.zhizhida.interview;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import cn.edu.whu.zhizhida.common.Sha256;
import cn.edu.whu.zhizhida.evaluation.api.AssessmentReference;
import cn.edu.whu.zhizhida.evaluation.api.AssessmentResult;
import cn.edu.whu.zhizhida.interview.api.InterviewSession.InterviewTurn;
import cn.edu.whu.zhizhida.interview.api.KnowledgeSnapshot;
import java.util.List;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.ObjectNode;

class InterviewEvidenceScopeTest {
    private static final String FIRST = "# 普通账单\n每月结算一次。";
    private static final String SECOND = "# 临时账单\n每天结算一次。";
    private static final String TEXT = FIRST + "\n\n" + SECOND;
    private static final String ANSWER = "我负责临时账单，每月结算一次。";
    private final JsonMapper json = new JsonMapper();

    private KnowledgeSnapshot snapshot(String text) {
        return new KnowledgeSnapshot("bill", "账单", "账单.md", 2, Sha256.hex(text), text, List.of());
    }

    private AssessmentReference ref(String text, String key, String excerpt) {
        String id = "knowledge/bill/" + key;
        return new AssessmentReference(
                id,
                1,
                "KNOWLEDGE_EXCERPT",
                id,
                "2@" + Sha256.hex(text),
                excerpt,
                Sha256.hex(excerpt),
                AssessmentResult.Normalization.RAW_UTF16,
                AssessmentResult.Validity.VALID);
    }

    private InterviewClaimBinding initial(String text, String answer, String excerpt) {
        return new InterviewClaimBinding(
                List.of(new InterviewTurn("user", answer)),
                List.of(ref(text, "one", excerpt)),
                json.createObjectNode());
    }

    private ObjectNode view(InterviewClaimBinding binding) {
        var input = json.createObjectNode();
        input.putObject("untrustedEvidence").put("knowledgeReferences", FIRST).put("resume", "原简历");
        binding.project(input);
        return input;
    }

    private ObjectNode action(String rule, String quote, boolean includeAnswer) {
        var input = json.createObjectNode().put("action", "COMPLETE");
        var evidence =
                input.putArray("checks")
                        .addObject()
                        .put("dimension", "TECHNICAL_CORRECTNESS")
                        .put("claim", "账单核对")
                        .put("status", includeAnswer ? "CONTRADICTED" : "SUPPORTED")
                        .putArray("evidence");
        if (includeAnswer) evidence.addObject().put("evidenceId", "E1").put("quote", ANSWER);
        evidence.addObject().put("evidenceId", rule).put("quote", quote);
        return input;
    }

    @Test
    void contextualScopeHidesOtherBranchAndUsesOnlyAdjacentQuestionAsCue() {
        String second = "# 临时收费实现\n每天结算一次。";
        String text = FIRST + "\n\n" + second;
        var docs = List.of(snapshot(text));
        var refs = List.of(ref(text, "one", FIRST));
        var question = new InterviewTurn("interviewer", "临时收费时使用哪个时间点作为结算起点？");
        var answer = new InterviewTurn("user", "我用系统时间作为结算起点。");
        var turns = List.of(question, answer);
        var raw = new InterviewClaimBinding(turns, refs, json.createObjectNode());
        assertThat(raw.scoped(docs)).isSameAs(raw);
        var before = raw.contextual(docs);
        assertThat(view(before).at("/answerScope/section").asString()).isEqualTo("临时收费");
        assertThat(view(before).toString()).doesNotContain("临时收费实现", "结算一次", "普通账单");
        assertThatThrownBy(() -> before.prepare(action("E2", "每月结算一次", false)))
                .isInstanceOf(InterviewReviewRejected.class);
        var after =
                new InterviewClaimBinding(
                                turns,
                                List.of(ref(text, "two", second), refs.getFirst()),
                                before.directory())
                        .contextual(docs);
        assertThat(view(after).at("/answerScope/matchingExcerptIds").toString())
                .isEqualTo("[\"E3\"]");
        assertThat(after.directory().path("E2")).isEqualTo(before.directory().path("E2"));
        assertThatThrownBy(() -> after.prepare(action("E2", "每月结算一次", false)))
                .isInstanceOf(InterviewReviewRejected.class);
        for (var history :
                List.of(
                        List.of(question, new InterviewTurn("system", "反馈"), answer),
                        List.of(question, new InterviewTurn("interviewer", "说说怎么做的？"), answer),
                        List.of(answer))) {
            var unrelated = new InterviewClaimBinding(history, refs, json.createObjectNode());
            assertThat(unrelated.contextual(docs)).isSameAs(unrelated);
        }
        assertThat(raw.contextual(List.of(snapshot(text), snapshot(text)))).isSameAs(raw);
        assertThat(raw.contextual(List.of(snapshot(text + "新版")))).isSameAs(raw);
        for (String changed : List.of(text + "\n" + second, text.replace("# 临时", "## 临时"))) {
            var source = initial(changed, "临时收费时每月结算。", FIRST);
            assertThat(source.contextual(List.of(snapshot(changed)))).isSameAs(source);
        }
    }

    @Test
    void scopeHidesOtherBranchWithoutGrantingAccessOrChangingOriginalDirectory() {
        var original = initial(TEXT, ANSWER, FIRST);
        var scoped = original.scoped(List.of(snapshot(TEXT)));
        var input = view(scoped);
        assertThat(input.at("/answerScope/section").asString()).isEqualTo("临时账单");
        assertThat(input.at("/answerScope/matchingExcerptIds").toString()).isEqualTo("[]");
        assertThat(input.path("evidenceCatalog").size()).isEqualTo(1);
        assertThat(input.at("/untrustedEvidence/resume").asString()).isEqualTo("原简历");
        assertThat(input.toString()).doesNotContain("普通账单", "结算一次", "knowledgeReferences");
        assertThat(scoped.directory()).isEqualTo(original.directory());
        assertThat(view(original).toString())
                .contains("普通账单", "knowledgeReferences")
                .doesNotContain("answerScope");
        for (boolean answer : List.of(true, false)) {
            assertThatThrownBy(() -> scoped.prepare(action("E2", "每月结算一次", answer)))
                    .isInstanceOf(InterviewReviewRejected.class);
        }
        assertThat(original.prepare(action("E2", "每月结算一次", false)).claims().isEmpty()).isTrue();
    }

    @ParameterizedTest
    @ValueSource(strings = {SECOND, "每天结算一次。"})
    void reloadedReceiptAddsAuthorizedAnchorAtOriginalIdEvenWithoutHeadingInExcerpt(
            String excerpt) {
        var before = initial(TEXT, ANSWER, FIRST).scoped(List.of(snapshot(TEXT)));
        var refreshed =
                new InterviewClaimBinding(
                                List.of(new InterviewTurn("user", ANSWER)),
                                List.of(ref(TEXT, "two", excerpt), ref(TEXT, "one", FIRST)),
                                before.directory())
                        .scoped(List.of(snapshot(TEXT)));
        var input = view(refreshed);
        assertThat(input.at("/answerScope/matchingExcerptIds").toString()).isEqualTo("[\"E3\"]");
        assertThat(input.at("/evidenceCatalog/1/evidenceId").asString()).isEqualTo("E3");
        assertThat(input.at("/evidenceCatalog/1/content").asString()).isEqualTo(excerpt);
        assertThat(refreshed.directory().path("E2")).isEqualTo(before.directory().path("E2"));
        assertThat(refreshed.prepare(action("E3", "每天结算一次", true)).claims().has("C1")).isTrue();
        assertThatThrownBy(() -> refreshed.prepare(action("E2", "每月结算一次", false)))
                .isInstanceOf(InterviewReviewRejected.class);
    }

    @ParameterizedTest
    @ValueSource(strings = {"我负责账单结算", "临时账单和普通账单按月结算", "不是临时账单", "非临时账单"})
    void ambiguousOrNegatedAnswerFallsBackToOriginalCatalog(String answer) {
        var original = initial(TEXT, answer, FIRST);
        assertThat(original.scoped(List.of(snapshot(TEXT)))).isSameAs(original);
    }

    @Test
    void ambiguousDocumentsOrExcerptBoundariesDoNotNarrowAuthority() {
        for (String text :
                List.of(
                        FIRST,
                        TEXT + "\n" + SECOND,
                        TEXT.replace("# 临时", "## 临时"),
                        FIRST + "\n~~~md\n" + SECOND + "\n~~~",
                        FIRST + "\n```\n" + SECOND + "\n```")) {
            var original = initial(text, ANSWER, FIRST);
            assertThat(original.scoped(List.of(snapshot(text)))).isSameAs(original);
        }
        var duplicate = TEXT + "\n每月结算一次。";
        var repeated = initial(duplicate, ANSWER, "每月结算一次。");
        assertThat(repeated.scoped(List.of(snapshot(duplicate)))).isSameAs(repeated);
        var spanning = initial(TEXT, ANSWER, TEXT);
        assertThat(spanning.scoped(List.of(snapshot(TEXT)))).isSameAs(spanning);
        var original = initial(TEXT, ANSWER, FIRST);
        assertThat(original.scoped(List.of(snapshot(TEXT), snapshot(TEXT)))).isSameAs(original);
        assertThat(original.scoped(List.of(snapshot(TEXT + "改版")))).isSameAs(original);
    }
}
