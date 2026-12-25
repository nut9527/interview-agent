package cn.edu.whu.zhizhida.interview.execution;

import static org.assertj.core.api.Assertions.*;

import cn.edu.whu.zhizhida.interview.InterviewDecisionContract;
import cn.edu.whu.zhizhida.interview.InterviewReviewRejected;
import cn.edu.whu.zhizhida.interview.api.InterviewDifficulty;
import cn.edu.whu.zhizhida.interview.api.InterviewTraining;
import cn.edu.whu.zhizhida.interview.api.KnowledgeSnapshot;
import cn.edu.whu.zhizhida.interview.api.QuestionSnapshot;
import java.io.IOException;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

class EvidenceReviewTest {
    private final JsonMapper json = new JsonMapper();
    private static final String QUOTE = "提交后确认";
    private static final Map<String, EvidenceReview.Source> REFERENCES =
            Map.of(
                    "knowledge/note/chunk-1",
                    new EvidenceReview.Source("提交后确认，重复投递通过业务键幂等处理。", true));

    private ObjectNode action(String action, String status, String source) {
        var result = json.createObjectNode().put("action", action);
        var check =
                result.putArray("checks")
                        .addObject()
                        .put("dimension", "TECHNICAL_CORRECTNESS")
                        .put("claim", "提交数据库后再确认消息可以避免数据丢失")
                        .put("status", status)
                        .put("nextAction", "检索确认丢失后的重复投递行为");
        var evidence = check.putArray("evidence");
        if (source != null) evidence.addObject().put("sourceId", source).put("quote", "提交后确认");
        return result;
    }

    private ObjectNode conflict(String answer, String rule, String answerValue, String ruleValue) {
        var candidate = action("COMPLETE", "CONTRADICTED", null);
        var check = (ObjectNode) candidate.at("/checks/0");
        var evidence = (ArrayNode) check.path("evidence");
        evidence.addObject().put("sourceId", "knowledge/note/chunk-1").put("quote", rule);
        evidence.addObject().put("sourceId", "answer-1").put("quote", answer);
        check.putObject("contrast").put("answer", answerValue).put("rule", ruleValue);
        return candidate;
    }

    @ParameterizedTest
    @CsvSource({
        "我按 UTC 算出当天零点,任务把该日期的零点按 UTC 解释,UTC,UTC",
        "影响零行就直接返回失败,任一步影响零行就正常返回失败,影响零行,返回失败",
        "索引不做删除,同步程序不执行删除,不做删除,应当删除",
        "我按最初的召回列表查地址,链接服务从重排前列表取地址,最初的召回列表,重排后列表",
        "我使用 UTC +8,系统使用 UTC+8,UTC +8,UTC+8",
        "先确认再提交,先提交再确认,先提交,先确认"
    })
    void identicalOrInventedOppositesCannotJustifyCorrection(
            String answer, String rule, String a, String b) {
        var candidate = conflict(answer, rule, a, b);
        assertThatThrownBy(() -> EvidenceReview.verifyContrasts(candidate))
                .isInstanceOfSatisfying(
                        InterviewReviewRejected.class,
                        error ->
                                assertThat(error.repairFeedback())
                                        .contains("contrast.answer", "contrast.rule")
                                        .doesNotContain(answer, rule));
    }

    @Test
    void aContrastMustBelongToTheFirstRuleActuallyPassedToTheFollowUp() {
        var candidate = conflict("确认后提交", "使用业务键去重", "确认后提交", QUOTE);
        ((ArrayNode) candidate.at("/checks/0/evidence"))
                .addObject()
                .put("sourceId", "knowledge/note/chunk-2")
                .put("quote", QUOTE);
        assertThatThrownBy(() -> EvidenceReview.verifyContrasts(candidate))
                .isInstanceOf(InterviewReviewRejected.class);
        ((ObjectNode) candidate.at("/checks/0")).remove("contrast");
        assertThatThrownBy(() -> EvidenceReview.verifyContrasts(candidate))
                .isInstanceOf(InterviewReviewRejected.class);
    }

    @Test
    void keepsTheVerifiedQuotesAndDiscardsTheTransientShortPhrases() {
        var candidate = conflict("我先确认再提交", QUOTE, "先确认", QUOTE);
        var sources = new HashMap<>(REFERENCES);
        sources.put("answer-1", new EvidenceReview.Source("我先确认再提交", false));
        EvidenceReview.verifyContrasts(candidate);
        EvidenceReview.validate(candidate, sources, false);
        assertThat(candidate.at("/checks/0").has("contrast")).isFalse();
        assertThat(candidate.at("/checks/0/evidence/1/quote").asString()).isEqualTo("我先确认再提交");
    }

    @Test
    void repeatedDimensionUsesActualPositionsAndDoesNotEchoUntrustedText() {
        var payload = action("COMPLETE", "INSUFFICIENT", null);
        var checks = (ArrayNode) payload.path("checks");
        var item = (ObjectNode) checks.path(0);
        checks.add(item.deepCopy().put("dimension", "RESPONSIBILITY"));
        checks.add(item.deepCopy().put("claim", "DO_NOT_ECHO"));
        var error =
                catchThrowableOfType(
                        InterviewReviewRejected.class,
                        () -> EvidenceReview.validate(payload, Map.of(), false));
        assertThat(error.repairFeedback())
                .contains("TECHNICAL_CORRECTNESS", "checks[0]", "checks[2]")
                .doesNotContain("DO_NOT_ECHO", "checks[1]");
        ((ObjectNode) checks.path(2)).put("dimension", "DO_NOT_ECHO");
        var invalid =
                catchThrowableOfType(
                        InterviewReviewRejected.class,
                        () -> EvidenceReview.validate(payload, Map.of(), false));
        assertThat(invalid.repairFeedback()).doesNotContain("DO_NOT_ECHO", "重复使用");
    }

    @Test
    void repairedActionCannotRequestAnotherRevisionOrMutateTheCheckpoint() {
        var cp = json.createObjectNode().put("actionRepaired", true);
        var before = cp.deepCopy();
        var revise = action("REVISE", "INSUFFICIENT", null);
        assertThatThrownBy(() -> EvidenceReview.apply(cp, revise))
                .isInstanceOf(InterviewReviewRejected.class);
        assertThat(cp).isEqualTo(before);
    }

    @Test
    void newEvidenceCanChangeAClaimAfterOnePersistentRevision() {
        var cp = json.createObjectNode();
        var unresolved = action("REVISE", "INSUFFICIENT", null);
        EvidenceReview.validate(unresolved, Map.of(), false);
        assertThat(EvidenceReview.apply(cp, unresolved)).isTrue();
        cp = (ObjectNode) json.readTree(cp.toString());
        var supported = action("COMPLETE", "SUPPORTED", "knowledge/note/chunk-1");
        EvidenceReview.validate(supported, REFERENCES, false);
        assertThat(EvidenceReview.apply(cp, supported)).isFalse();
        assertThat(cp.path("evidenceHistory")).hasSize(2);
        assertThat(cp.path("evidenceReview").get(0).path("status").asString())
                .isEqualTo("SUPPORTED");
        var saved = cp;
        assertThatThrownBy(() -> EvidenceReview.apply(saved, unresolved))
                .isInstanceOf(InterviewReviewRejected.class);
        assertThat(saved.path("evidenceReview").get(0).path("status").asString())
                .isEqualTo("SUPPORTED");
    }

    @Test
    void structuredGoalActionMayCompactDuplicateUnknownChecksOnly() {
        var candidate = action("COMPLETE", "INSUFFICIENT", null);
        var original = (ArrayNode) candidate.path("checks");
        original.add(((ObjectNode) original.get(0)).deepCopy().put("claim", "如何观察消息重投"));
        var compacted = EvidenceReview.compactUnresolved(candidate);
        assertThat(original).hasSize(2);
        assertThat(compacted.path("checks")).hasSize(1);
        EvidenceReview.validate(compacted, REFERENCES, false);

        original.add(
                action("COMPLETE", "SUPPORTED", "knowledge/note/chunk-1").path("checks").get(0));
        assertThatThrownBy(
                        () ->
                                EvidenceReview.validate(
                                        EvidenceReview.compactUnresolved(candidate),
                                        REFERENCES,
                                        false))
                .isInstanceOf(InterviewReviewRejected.class);
    }

    @Test
    void unsupportedOrFabricatedSourcesAreRejected() {
        assertThatThrownBy(
                        () ->
                                EvidenceReview.validate(
                                        action("COMPLETE", "SUPPORTED", null), Map.of(), false))
                .isInstanceOf(InterviewReviewRejected.class);
        assertThatThrownBy(
                        () ->
                                EvidenceReview.validate(
                                        action("COMPLETE", "SUPPORTED", "answer-2"),
                                        Map.of("answer-1", new EvidenceReview.Source(QUOTE, false)),
                                        false))
                .isInstanceOf(InterviewReviewRejected.class);
        assertThatThrownBy(
                        () ->
                                EvidenceReview.validate(
                                        action("COMPLETE", "SUPPORTED", "answer-1"),
                                        Map.of(
                                                "answer-1",
                                                new EvidenceReview.Source("先确认再提交", false)),
                                        false))
                .isInstanceOf(InterviewReviewRejected.class);
        var empty = json.createObjectNode();
        empty.putArray("checks");
        assertThatThrownBy(() -> EvidenceReview.validate(empty, Map.of(), false))
                .isInstanceOf(InterviewReviewRejected.class);
    }

    @Test
    void legacyActionRejectsBareChunkIdEvenWhenTheQuoteMatches() {
        var candidate = action("COMPLETE", "SUPPORTED", "chunk-1");
        var rejected =
                catchThrowableOfType(
                        InterviewReviewRejected.class,
                        () -> EvidenceReview.validate(candidate, REFERENCES, false));
        assertThat(rejected).isNotNull();
        assertThat(json.readTree(rejected.repairFeedback()).path("constraint").asString())
                .contains("sourceId", "chunkId");

        ((ObjectNode) candidate.at("/checks/0/evidence/0"))
                .put("sourceId", "knowledge/note/chunk-1");
        EvidenceReview.validate(candidate, REFERENCES, false);
    }

    @Test
    void legacyActionRequiresAllCheckFieldsEvenWhenNoFurtherActionIsNeeded() {
        var candidate = action("COMPLETE", "SUPPORTED", "knowledge/note/chunk-1");
        ((ObjectNode) candidate.at("/checks/0")).put("nextAction", "");
        EvidenceReview.validate(candidate, REFERENCES, false);
        for (var field : List.of("dimension", "claim", "status", "evidence", "nextAction")) {
            var incomplete = candidate.deepCopy();
            ((ObjectNode) incomplete.at("/checks/0")).remove(field);
            assertThatThrownBy(() -> EvidenceReview.validate(incomplete, REFERENCES, false))
                    .as("missing checks[0].%s", field)
                    .isInstanceOf(InterviewReviewRejected.class);
        }
    }

    @Test
    void archivedOrderBFinalCannotClaimSupportForUncheckedExpression() throws IOException {
        var order = orderB();
        var rejected =
                catchThrowableOfType(
                        InterviewReviewRejected.class,
                        () ->
                                EvidenceReview.validateFinal(
                                        order.initial(), order.checks(), order.sources()));
        assertThat(rejected).isNotNull();
        assertThat(rejected.fieldPath()).isEqualTo("assessment");
        assertThat(rejected.repairFeedback()).contains("EXPRESSION", "INSUFFICIENT");
        EvidenceReview.validateFinal(order.corrected(), order.checks(), order.sources());
    }

    @Test
    void legacyEvidenceGateAloneCannotDetectClaimDriftWithUnchangedQuotes() throws IOException {
        var order = orderB();
        var item =
                (ObjectNode)
                        order.corrected().at("/assessment/detail/items").values().stream()
                                .filter(
                                        row ->
                                                "TECHNICAL_CORRECTNESS"
                                                        .equals(row.path("dimension").asString()))
                                .findFirst()
                                .orElseThrow();
        assertThat(item.path("claimStatus").asString()).isEqualTo("SUPPORTED");
        assertThat(item.at("/citations/0/quote").asString()).contains("提交后才 ACK");
        assertThat(item.at("/citations/1/quote").asString()).contains("提交后才发送 ACK");
        item.put("claimText", "消费者在订单事务提交前就已发送 ACK。");

        // 记录旧版校验的边界：同维度、同状态和逐字引文仍不能保证结论与引文语义一致。
        assertThatCode(
                        () ->
                                EvidenceReview.validateFinal(
                                        order.corrected(), order.checks(), order.sources()))
                .doesNotThrowAnyException();
    }

    private record OrderB(
            JsonNode checks,
            JsonNode initial,
            JsonNode corrected,
            Map<String, EvidenceReview.Source> sources) {}

    private OrderB orderB() throws IOException {
        JsonNode fixture;
        try (var stream = getClass().getResourceAsStream("/order-archived-output-repair.json")) {
            assertThat(stream).isNotNull();
            fixture = json.readTree(stream);
        }
        var sample =
                fixture.path("samples").values().stream()
                        .filter(row -> "B".equals(row.path("branch").asString()))
                        .findFirst()
                        .orElseThrow();
        var sources = new HashMap<String, EvidenceReview.Source>();
        sources.put("answer-1", new EvidenceReview.Source(sample.path("answer").asString(), false));
        for (var side : List.of(fixture.at("/finding/left"), fixture.at("/finding/right"))) {
            var key =
                    "knowledge/"
                            + side.path("documentId").asString()
                            + "/"
                            + side.path("chunkId").asString();
            sources.put(key, new EvidenceReview.Source(side.path("quote").asString(), true));
        }
        var action =
                InterviewDecisionContract.parse(json, sample.path("action").asString(), "ACTION");
        EvidenceReview.validate(action, sources, false);
        var initial =
                InterviewDecisionContract.parseMaterialFinal(
                        json, sample.path("initialFinal").asString());
        return new OrderB(
                action.path("checks"),
                initial.path("result"),
                sample.at("/correctedFinal/result"),
                sources);
    }

    @Test
    void finalCannotPromoteUnknownOrMakeUnreviewedMajorCorrections() {
        var result =
                json.readTree(
                        """
                {"assessment":{"detail":{"items":[{"dimension":"TECHNICAL_CORRECTNESS","claimStatus":"SUPPORTED","majorCorrection":false}]}}}
                """);
        assertThatThrownBy(
                        () ->
                                EvidenceReview.validateFinal(
                                        result,
                                        action("COMPLETE", "INSUFFICIENT", null).path("checks"),
                                        REFERENCES))
                .isInstanceOf(InterviewReviewRejected.class);
        ((ObjectNode) result.path("assessment").path("detail").path("items").get(0))
                .put("majorCorrection", true)
                .put("claimStatus", "CONTRADICTED");
        assertThatThrownBy(
                        () ->
                                EvidenceReview.validateFinal(
                                        result, json.createArrayNode(), REFERENCES))
                .isInstanceOf(InterviewReviewRejected.class);
        assertThatThrownBy(
                        () ->
                                EvidenceReview.validateFinal(
                                        result,
                                        action("COMPLETE", "CONTRADICTED", "answer-1")
                                                .path("checks"),
                                        REFERENCES))
                .isInstanceOf(InterviewReviewRejected.class);
        assertThatCode(
                        () ->
                                EvidenceReview.validateFinal(
                                        result,
                                        action("COMPLETE", "CONTRADICTED", "knowledge/note/chunk-1")
                                                .path("checks"),
                                        REFERENCES))
                .doesNotThrowAnyException();
    }

    @Test
    void initialQuestionAndKnowledgeUseTheSameKeysAsFinalAssessmentWithoutToolCalls() {
        var question = question(QUOTE);
        var excerpt = new KnowledgeSnapshot.Excerpt("chunk-1", "确认时机", 1, 1, QUOTE);
        var doc =
                new KnowledgeSnapshot(
                        "note",
                        "消息确认",
                        "资料",
                        1,
                        InterviewRunStore.sha(QUOTE),
                        QUOTE,
                        List.of(excerpt));
        var training = new InterviewTraining(null, null, question, List.of(doc));
        var sources = EvidenceReview.references(1, training, List.of());
        assertThat(sources.keySet()).containsExactly("question/q1", "knowledge/note/chunk-1");
        for (var source : sources.keySet()) {
            var action = action("COMPLETE", "CONTRADICTED", source);
            EvidenceReview.validate(action, sources, false);
            EvidenceReview.validateFinal(
                    finalAssessment("CONTRADICTED", true), action.path("checks"), sources);
        }
    }

    @Test
    void referenceCatalogKeepsFinalSizeLimitsAndDoesNotAuthorizeOmittedText() {
        var training = new InterviewTraining(null, null, question(QUOTE.repeat(501)), List.of());
        var sources = EvidenceReview.references(1, training, List.of());
        assertThat(sources).isEmpty();
        assertThatThrownBy(
                        () ->
                                EvidenceReview.validate(
                                        action("COMPLETE", "CONTRADICTED", "question/q1"),
                                        sources,
                                        false))
                .isInstanceOf(InterviewReviewRejected.class);
        var excerpt = new KnowledgeSnapshot.Excerpt("found", "确认", 1, 1, QUOTE);
        var retrieved = new KnowledgeSnapshot.Reference("note", "资料", 2, "hash", List.of(excerpt));
        var retrievedSources = EvidenceReview.references(1, training, List.of(retrieved));
        assertThat(retrievedSources.keySet()).containsExactly("knowledge/note/found");
        EvidenceReview.validate(
                action("COMPLETE", "SUPPORTED", "knowledge/note/found"), retrievedSources, false);
    }

    @Test
    void referenceAuthorityComesFromCatalogAndNotSlashesInAnIdentifier() {
        var selfReport = Map.of("resume/project", new EvidenceReview.Source(QUOTE, false));
        var check = action("COMPLETE", "CONTRADICTED", "resume/project");
        EvidenceReview.validate(check, selfReport, false);
        assertThatThrownBy(
                        () ->
                                EvidenceReview.validateFinal(
                                        finalAssessment("CONTRADICTED", true),
                                        check.path("checks"),
                                        selfReport))
                .isInstanceOf(InterviewReviewRejected.class);
        var external = Map.of("reference", new EvidenceReview.Source(QUOTE, true));
        EvidenceReview.validateFinal(
                finalAssessment("CONTRADICTED", true),
                action("COMPLETE", "CONTRADICTED", "reference").path("checks"),
                external);
        assertThatThrownBy(
                        () ->
                                EvidenceReview.validateFinal(
                                        finalAssessment("CONTRADICTED", true),
                                        check.path("checks"),
                                        Map.of()))
                .isInstanceOf(InterviewReviewRejected.class);
    }

    @Test
    void legacyItemsCannotBypassUnresolvedChecksEvenWhenDetailPreservesUnknown() {
        var checks = action("COMPLETE", "INSUFFICIENT", null).path("checks");
        ((ObjectNode) checks.get(0)).put("dimension", "CAUSAL_EXPLANATION");
        var payload = json.createObjectNode();
        var assessment = payload.putObject("assessment");
        var legacy =
                assessment
                        .putArray("items")
                        .addObject()
                        .put("dimension", "CAUSAL_EXPLANATION")
                        .put("claimStatus", "SUPPORTED");
        assertThatThrownBy(() -> EvidenceReview.validateFinal(payload, checks, Map.of()))
                .isInstanceOf(InterviewReviewRejected.class);
        assessment.set(
                "detail", finalAssessment("INSUFFICIENT", false).path("assessment").path("detail"));
        ((ObjectNode) assessment.path("detail").path("items").get(0))
                .put("dimension", "CAUSAL_EXPLANATION");
        assertThatThrownBy(() -> EvidenceReview.validateFinal(payload, checks, Map.of()))
                .isInstanceOf(InterviewReviewRejected.class);
        legacy.put("claimStatus", "INSUFFICIENT");
        EvidenceReview.validateFinal(payload, checks, Map.of());
    }

    @Test
    void finalCannotReverseSupportOrContradictionButMayKeepUncertainty() {
        for (var checked : List.of("SUPPORTED", "CONTRADICTED")) {
            var checks = action("COMPLETE", checked, "knowledge/note/chunk-1").path("checks");
            String opposite = checked.equals("SUPPORTED") ? "CONTRADICTED" : "SUPPORTED";
            assertThatThrownBy(
                            () ->
                                    EvidenceReview.validateFinal(
                                            finalAssessment(opposite, false), checks, REFERENCES))
                    .isInstanceOf(InterviewReviewRejected.class);
            for (var uncertain : List.of("INSUFFICIENT", "DISPUTED"))
                EvidenceReview.validateFinal(finalAssessment(uncertain, false), checks, REFERENCES);
        }
        var otherDimension = action("COMPLETE", "CONTRADICTED", "knowledge/note/chunk-1");
        ((ObjectNode) otherDimension.path("checks").get(0)).put("dimension", "EXPRESSION");
        assertThatThrownBy(
                        () ->
                                EvidenceReview.validateFinal(
                                        finalAssessment("CONTRADICTED", true),
                                        otherDimension.path("checks"),
                                        REFERENCES))
                .isInstanceOf(InterviewReviewRejected.class);
    }

    @Test
    void openingHasNoAssessmentToGate() {
        EvidenceReview.validateFinal(
                json.createObjectNode().put("question", "如何处理重复投递？"),
                json.createArrayNode(),
                Map.of());
    }

    @Test
    void uncheckedDimensionsCannotBorrowAnotherDimensionsCheck() {
        var action = action("COMPLETE", "SUPPORTED", "knowledge/note/chunk-1");
        ((ObjectNode) action.path("checks").get(0)).put("dimension", "EXPRESSION");
        for (var checks : List.of(action.path("checks"), json.createArrayNode())) {
            for (var conclusion : List.of("SUPPORTED", "CONTRADICTED"))
                assertThatThrownBy(
                                () ->
                                        EvidenceReview.validateFinal(
                                                finalAssessment(conclusion, false),
                                                checks,
                                                REFERENCES))
                        .isInstanceOf(InterviewReviewRejected.class);
            for (var conclusion : List.of("INSUFFICIENT", "DISPUTED"))
                EvidenceReview.validateFinal(
                        finalAssessment(conclusion, false), checks, REFERENCES);
        }
        var legacy = json.createObjectNode();
        legacy.putObject("assessment")
                .putArray("items")
                .addObject()
                .put("dimension", "CAUSAL_EXPLANATION")
                .put("claimStatus", "SUPPORTED");
        assertThatThrownBy(
                        () ->
                                EvidenceReview.validateFinal(
                                        legacy, action.path("checks"), REFERENCES))
                .isInstanceOf(InterviewReviewRejected.class);
    }

    private JsonNode finalAssessment(String status, boolean correction) {
        var payload = json.createObjectNode();
        payload.putObject("assessment")
                .putObject("detail")
                .putArray("items")
                .addObject()
                .put("dimension", "TECHNICAL_CORRECTNESS")
                .put("claimStatus", status)
                .put("majorCorrection", correction);
        return payload;
    }

    private QuestionSnapshot question(String reference) {
        return new QuestionSnapshot(
                "q1",
                1,
                "消息确认",
                "何时确认？",
                "DATABASE",
                "storage",
                InterviewDifficulty.STANDARD,
                List.of(),
                List.of(),
                reference,
                List.of(),
                List.of(),
                "CURATED",
                "资料",
                null);
    }
}
