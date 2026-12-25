package cn.edu.whu.zhizhida.interview;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import cn.edu.whu.zhizhida.common.Sha256;
import cn.edu.whu.zhizhida.common.execution.RunFailureException;
import cn.edu.whu.zhizhida.evaluation.EvaluationEngine;
import cn.edu.whu.zhizhida.evaluation.api.AssessmentReference;
import cn.edu.whu.zhizhida.evaluation.api.AssessmentResult;
import cn.edu.whu.zhizhida.interview.api.InterviewAgentState.Action;
import cn.edu.whu.zhizhida.interview.api.InterviewAgentState.Competency;
import cn.edu.whu.zhizhida.interview.api.InterviewSession.InterviewTurn;
import cn.edu.whu.zhizhida.interview.domain.InterviewAgentPolicy.Routing;
import java.time.Instant;
import java.util.List;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.ObjectNode;

class InterviewClaimBindingTest {
    private static final String EARLIER = "我用 Redis 预筛。";
    private static final String LATEST = "我负责订单消费。先 ACK，再提交事务。ACK 会重试。";
    private static final String QUOTE = "先 ACK，再提交事务";
    private static final String REFERENCE = "先提交事务，再 ACK";
    private static final String KEY = "knowledge/order/chunk-1";
    private final JsonMapper json = new JsonMapper();
    private final List<InterviewTurn> turns =
            List.of(
                    new InterviewTurn("user", EARLIER),
                    new InterviewTurn("interviewer", "消息如何确认？"),
                    new InterviewTurn("user", LATEST));
    private final List<AssessmentReference> refs = List.of(reference(KEY, REFERENCE));
    private final InterviewClaimBinding binding =
            new InterviewClaimBinding(turns, refs, json.createObjectNode());

    private static AssessmentReference reference(String key, String text) {
        return new AssessmentReference(
                key,
                1,
                "KNOWLEDGE_EXCERPT",
                key,
                "1",
                text,
                Sha256.hex(text),
                AssessmentResult.Normalization.RAW_UTF16,
                AssessmentResult.Validity.VALID);
    }

    private ObjectNode evidence(String id, String quote) {
        return json.createObjectNode().put("evidenceId", id).put("quote", quote);
    }

    private ObjectNode action(String dimension, String status, ObjectNode... evidence) {
        var action = json.createObjectNode().put("action", "COMPLETE");
        var check =
                action.putArray("checks")
                        .addObject()
                        .put("dimension", dimension)
                        .put("claim", "候选人自述先 ACK 再提交事务")
                        .put("status", status);
        var citations = check.putArray("evidence");
        for (var item : evidence) citations.add(item);
        return action;
    }

    @Test
    void bindsContradictionToBothSourcesAndKeepsTechnicalCorrectionDisputed() {
        var input =
                action(
                        "TECHNICAL_CORRECTNESS",
                        "CONTRADICTED",
                        evidence("E1", QUOTE),
                        evidence("E2", REFERENCE));
        var proposal = binding.prepare(input);
        var check = proposal.action().at("/checks/0");
        assertThat(check.at("/evidence/0/sourceId").asString()).isEqualTo("answer-2");
        assertThat(check.at("/evidence/1/sourceId").asString()).isEqualTo(KEY);
        assertThat(check.at("/evidence/0").has("evidenceId")).isFalse();
        assertThat(check.path("nextAction").asString()).isEmpty();
        assertThat(input.at("/checks/0").has("nextAction")).isFalse();

        var claim = proposal.claims().path("C1");
        assertThat(claim.path("dimension")).isEqualTo(check.path("dimension"));
        assertThat(claim.path("claimText")).isEqualTo(check.path("claim"));
        assertThat(claim.path("claimStatus").asString()).isEqualTo("CONTRADICTED");
        assertThat(claim.path("majorCorrection").asBoolean()).isTrue();
        assertThat(claim.path("limitation").asString()).isNotBlank();
        assertThat(claim.at("/citations/0/relation").asString()).isEqualTo("SELF_REPORT");
        assertThat(claim.at("/citations/1/relation").asString()).isEqualTo("COUNTEREVIDENCE");
        assertThat(claim.at("/citations/1/anchorId"))
                .isEqualTo(binding.directory().at("/E2/anchorId"));

        var result =
                json.createObjectNode()
                        .put("feedback", "消息确认顺序需要核对。")
                        .put("nextQuestion", "消费失败会怎样？");
        result.putArray("claimIds").add("C1");
        InterviewClaimBinding.expand(result, proposal.claims());
        assertThat(result.has("claimIds")).isFalse();
        assertThat(result.at("/assessment/detail/items/0")).isEqualTo(claim);
        InterviewOutputContract.completeSparseAssessment(result);
        var reply =
                new InterviewOutputCodec()
                        .parseReviewWithAnchors(
                                result, "", false, InterviewCitationAnchors.catalog(turns, refs));
        var detail =
                new EvaluationEngine()
                        .evaluateAnswer(
                                1,
                                "answer-2",
                                LATEST,
                                Instant.EPOCH,
                                reply.assessment(),
                                "GENERAL",
                                refs)
                        .detail();
        assertThat(detail.evidence())
                .extracting(AssessmentResult.Evidence::quote)
                .containsExactlyInAnyOrder(QUOTE, REFERENCE);
        assertThat(detail.items().stream().filter(item -> item.majorCorrection()).toList())
                .singleElement()
                .satisfies(
                        item ->
                                assertThat(item.claim().status())
                                        .isEqualTo(AssessmentResult.ClaimStatus.DISPUTED));
    }

    @Test
    void oneTechnicalClaimControlsTheQuestionEvenWhenPersonalContributionsComeFirst() {
        for (var status : List.of("CONTRADICTED", "SUPPORTED")) {
            var proposal =
                    binding.prepare(
                            action(
                                    "TECHNICAL_CORRECTNESS",
                                    status,
                                    evidence("E1", QUOTE),
                                    evidence("E2", REFERENCE)));
            var claims =
                    binding.prepare(
                                    action(
                                            "RESPONSIBILITY",
                                            "SUPPORTED",
                                            evidence("E1", "我负责订单消费")))
                            .claims();
            claims.set("C2", proposal.claims().path("C1"));
            var rules =
                    InterviewClaimBinding.checkedRules(
                            json.createArrayNode().add(proposal.action()));
            var target = InterviewClaimBinding.followUpTarget(claims, rules, proposal.boundary());
            assertThat(target.has("verified")).isFalse();
            assertThat(target.path("mode").asString())
                    .isEqualTo(status.equals("CONTRADICTED") ? "RECONCILE" : "TEST_BOUNDARY");
            assertThat(target.path("claimId").asString()).isEqualTo("C2");
            assertThat(target.path("condition").asString()).isEqualTo(REFERENCE);
            assertThat(target.path("answerAtIssue").asString()).isEqualTo(QUOTE);
        }
    }

    @Test
    void missingRuleAndMissingPersonalAccountAskDifferentQuestionsWithoutInventingAClaim() {
        var proposal =
                binding.prepare(
                        action("TECHNICAL_CORRECTNESS", "SUPPORTED", evidence("E2", REFERENCE)));
        var history = json.createArrayNode().add(proposal.action());
        var rules = InterviewClaimBinding.checkedRules(history);
        assertThat(InterviewClaimBinding.followUpTarget(proposal.claims(), rules, null))
                .isEqualTo(
                        json.createObjectNode()
                                .put("mode", "ASK_PRACTICE")
                                .put("condition", REFERENCE));
        history.add(action("TECHNICAL_CORRECTNESS", "INSUFFICIENT"));
        assertThat(
                        InterviewClaimBinding.followUpTarget(
                                proposal.claims(),
                                InterviewClaimBinding.checkedRules(history),
                                null))
                .isEqualTo(json.createObjectNode().put("mode", "FIND_FACT"));
    }

    @Test
    void theFirstVerifiedRuleKeepsTheIdentityCheckSeparateFromDeliveryOutcomes() {
        String answer = "我用 deliveryTag 查记录，人工补发只发送一次。";
        String identity = "投递标签只在本次投递的通道内有效。";
        String delivery = "人工补发沿用原通知业务编号。";
        var binder =
                new InterviewClaimBinding(
                        List.of(new InterviewTurn("user", answer)),
                        List.of(reference(KEY, identity + delivery)),
                        json.createObjectNode());
        var check =
                action(
                        "TECHNICAL_CORRECTNESS",
                        "CONTRADICTED",
                        evidence("E2", identity),
                        evidence("E1", "我用 deliveryTag 查记录"),
                        evidence("E2", delivery));
        var proposal = binder.prepare(check);
        var rules =
                InterviewClaimBinding.checkedRules(json.createArrayNode().add(proposal.action()));
        var target = InterviewClaimBinding.followUpTarget(proposal.claims(), rules, null);
        assertThat(target.path("condition").asString()).isEqualTo(identity);
        assertThat(target.path("answerAtIssue").asString()).isEqualTo("我用 deliveryTag 查记录");
        assertThat(target.toString()).doesNotContain(delivery, "只发送一次", "ACK");
    }

    @ParameterizedTest
    @ValueSource(strings = {"检查在哪一步？还检查了什么？", "在哪里配置?谁来配置？", "在哪检查？请再解释原因。", "请说明检查时机"})
    void invalidQuestionShapeRequestsARewriteInsteadOfCuttingTheText(String question) {
        assertThatThrownBy(() -> InterviewClaimBinding.validateQuestion(question))
                .isInstanceOfSatisfying(
                        InterviewReviewRejected.class,
                        error ->
                                assertThat(error.repairFeedback())
                                        .contains("nextQuestion", "followUpTarget", "一个事实"));
    }

    @Test
    void theQuestionMayOfferTwoAlternativesForTheSameFact() {
        InterviewClaimBinding.validateQuestion("你们在入队时还是消费时检查选课状态？");
        InterviewClaimBinding.validateQuestion("  候补超时配置在哪里维护?  ");
    }

    @Test
    void theVerifiedExperimentIsSeparateFromTheImplementationAndTheAssessment() {
        String method = "编辑后我先提交数据库再删除缓存。";
        String trial = "我顺序编辑再读取时看到了新说明。";
        var binder =
                new InterviewClaimBinding(
                        List.of(new InterviewTurn("user", method + trial)),
                        List.of(reference(KEY, method)),
                        json.createObjectNode());
        var input =
                action(
                        "TECHNICAL_CORRECTNESS",
                        "SUPPORTED",
                        evidence("E1", method),
                        evidence("E2", method));
        var check = (ObjectNode) input.at("/checks/0");
        check.put("claim", "说明编辑后删除缓存");
        check.putObject("boundary").put("axis", "CONCURRENCY").put("verified", trial);
        var proposal = binder.prepare(input);
        var rules =
                InterviewClaimBinding.checkedRules(json.createArrayNode().add(proposal.action()));
        var target =
                InterviewClaimBinding.followUpTarget(proposal.claims(), rules, proposal.boundary());
        assertThat(target.path("mode").asString()).isEqualTo("TEST_BOUNDARY");
        assertThat(target.path("axis").asString()).isEqualTo("CONCURRENCY");
        assertThat(target.path("verified").asString()).isEqualTo(trial);
        assertThat(target.path("answerAtIssue").asString()).isEqualTo(method);
        assertThat(input.at("/checks/0").has("boundary")).isTrue();
        assertThat(proposal.action().at("/checks/0").has("boundary")).isFalse();
        assertThat(proposal.claims().toString()).doesNotContain(trial, "CONCURRENCY");
    }

    @Test
    void boundaryMustBeOneKnownDirectionAndAUniqueQuoteFromTheCurrentAnswer() {
        for (var invalid :
                List.of(
                        json.createObjectNode().put("axis", "FAILURE").put("verified", EARLIER),
                        json.createObjectNode().put("axis", "CHANGE").put("verified", REFERENCE),
                        json.createObjectNode().put("axis", "TRADEOFF").put("verified", "ACK"),
                        json.createObjectNode().put("axis", "FOLLOW_UP").put("verified", QUOTE),
                        json.createObjectNode()
                                .put("axis", "CONCURRENCY")
                                .put("verified", QUOTE)
                                .put("hint", "重写问题"))) {
            var input =
                    action(
                            "TECHNICAL_CORRECTNESS",
                            "SUPPORTED",
                            evidence("E1", QUOTE),
                            evidence("E2", REFERENCE));
            ((ObjectNode) input.at("/checks/0")).set("boundary", invalid);
            assertThatThrownBy(() -> binding.prepare(input))
                    .isInstanceOfSatisfying(
                            InterviewReviewRejected.class,
                            error ->
                                    assertThat(error.repairFeedback())
                                            .contains("boundary")
                                            .doesNotContain("重写问题"));
        }
    }

    @Test
    void contradictoryOrReferenceOnlyChecksCannotAuthorizeAnExperiment() {
        for (var input :
                List.of(
                        action(
                                "TECHNICAL_CORRECTNESS",
                                "CONTRADICTED",
                                evidence("E1", QUOTE),
                                evidence("E2", REFERENCE)),
                        action("TECHNICAL_CORRECTNESS", "SUPPORTED", evidence("E2", REFERENCE)),
                        action("EVIDENCE_SUFFICIENCY", "SUPPORTED", evidence("E1", QUOTE)),
                        action(
                                        "TECHNICAL_CORRECTNESS",
                                        "SUPPORTED",
                                        evidence("E1", QUOTE),
                                        evidence("E2", REFERENCE))
                                .put("action", "REVISE"))) {
            ((ObjectNode) input.at("/checks/0"))
                    .putObject("boundary")
                    .put("axis", "CHANGE")
                    .put("verified", QUOTE);
            assertThatThrownBy(() -> binding.prepare(input))
                    .isInstanceOf(InterviewReviewRejected.class);
        }
    }

    @Test
    void rejectsAmbiguousFabricatedAndOutOfScopeCitationsWithoutSearchingOtherSources() {
        var valid = evidence("E1", QUOTE);
        for (var invalid :
                List.of(
                        evidence("E1", "ACK"),
                        evidence("E1", "从不重试"),
                        evidence("E1", EARLIER),
                        evidence("E1", REFERENCE),
                        evidence("E99", QUOTE),
                        evidence("answer-2", QUOTE),
                        evidence("E1", QUOTE).put("sourceId", KEY))) {
            assertThatThrownBy(() -> binding.prepare(action("EXPRESSION", "SUPPORTED", invalid)))
                    .as("citation %s", invalid)
                    .isInstanceOf(InterviewReviewRejected.class);
        }
        assertThatThrownBy(() -> binding.prepare(action("EXPRESSION", "SUPPORTED", valid, valid)))
                .isInstanceOf(InterviewReviewRejected.class);
        assertThat(binding.prepare(action("EXPRESSION", "SUPPORTED", valid)).claims().has("C1"))
                .isTrue();
    }

    @Test
    void aReferenceAloneCanOnlyRecordBackgroundEvenWhenTheModelSaysSupported() {
        var proposal =
                binding.prepare(
                        action("TECHNICAL_CORRECTNESS", "SUPPORTED", evidence("E2", REFERENCE)));
        assertThat(proposal.action().at("/checks/0/evidence/0/sourceId").asString()).isEqualTo(KEY);
        assertThat(proposal.claims()).isEmpty();
        assertThatThrownBy(
                        () ->
                                InterviewClaimBinding.expand(
                                        json.readTree("{\"claimIds\":[\"C1\"]}"),
                                        proposal.claims()))
                .isInstanceOf(InterviewReviewRejected.class);
        assertThatThrownBy(
                        () ->
                                binding.prepare(
                                        action(
                                                "TECHNICAL_CORRECTNESS",
                                                "SUPPORTED",
                                                evidence("E2", "伪造资料"))))
                .isInstanceOf(InterviewReviewRejected.class);
    }

    @Test
    void onlyAFullyDeterminedFollowUpMayOmitTheAction() {
        var current = new Competency("concurrency", "并发控制", "解释幂等边界");
        var forced = new Routing(current, null, List.of(Action.FOLLOW_UP), 2, 2, List.of(), 6);
        var optional =
                new Routing(
                        current,
                        new Competency("storage", "数据存储", "事务"),
                        List.of(Action.FOLLOW_UP, Action.ADVANCE),
                        2,
                        1,
                        List.of(),
                        6);
        var result = json.createObjectNode();
        var decision = result.putObject("agentDecision");
        InterviewClaimBinding.completeForcedFollowUp(
                result, InterviewAgentContext.encode("", null, optional));
        assertThat(decision).isEmpty();
        decision.put("action", "FOLLOW_UP");
        InterviewClaimBinding.completeForcedFollowUp(
                result, InterviewAgentContext.encode("", null, optional));
        assertThat(decision.path("nextCompetencyId").asString()).isEqualTo("concurrency");
        decision.removeAll();
        String context = InterviewAgentContext.encode("", null, forced);
        InterviewClaimBinding.completeForcedFollowUp(result, context);
        assertThat(decision.path("action").asString()).isEqualTo("FOLLOW_UP");
        assertThat(decision.path("nextCompetencyId").asString()).isEqualTo("concurrency");
        decision.put("nextCompetencyId", "storage");
        InterviewClaimBinding.completeForcedFollowUp(result, context);
        assertThat(decision.path("nextCompetencyId").asString()).isEqualTo("storage");
        decision.put("action", "ADVANCE").remove("nextCompetencyId");
        InterviewClaimBinding.completeForcedFollowUp(result, context);
        assertThat(decision.path("action").asString()).isEqualTo("ADVANCE");
        assertThat(decision.has("nextCompetencyId")).isFalse();
    }

    @Test
    void aChoiceToAdvanceOrAnIllegalFollowUpCannotBorrowTheCurrentTarget() {
        var current = new Competency("ownership", "项目职责", "负责的环节");
        var next = new Competency("design", "设计", "备选方案");
        var advanceOnly = new Routing(current, next, List.of(Action.ADVANCE), 1, 1, List.of(), 6);
        var result = json.createObjectNode();
        var decision = result.putObject("agentDecision");
        for (String action : List.of("FOLLOW_UP", "ADVANCE", "OTHER")) {
            decision.put("action", action);
            InterviewClaimBinding.completeForcedFollowUp(
                    result, InterviewAgentContext.encode("", null, advanceOnly));
            assertThat(decision.has("nextCompetencyId")).isFalse();
        }
        assertThatThrownBy(() -> InterviewClaimBinding.validateQuestion("为什么选条件更新？你怎么验证不会超卖？"))
                .isInstanceOf(InterviewReviewRejected.class);
    }

    @Test
    void technicalCorrectionRequiresLatestAnswerAndIndependentCounterevidence() {
        var answer = evidence("E1", QUOTE);
        var ref = evidence("E2", REFERENCE);
        for (var invalid :
                List.of(
                        action("TECHNICAL_CORRECTNESS", "CONTRADICTED", answer),
                        action("TECHNICAL_CORRECTNESS", "CONTRADICTED", ref),
                        action("TECHNICAL_CORRECTNESS", "SUPPORTED", answer),
                        action("EXPRESSION", "CONTRADICTED", answer, ref))) {
            assertThatThrownBy(() -> binding.prepare(invalid))
                    .isInstanceOf(InterviewReviewRejected.class);
        }
    }

    @Test
    void historicalAnswerCanIdentifyAGapButNeverSupportTheCurrentAssessment() {
        var old = evidence("E3", EARLIER);
        var candidate = action("RESPONSIBILITY", "INSUFFICIENT", old);
        var proposal = binding.prepare(candidate);
        assertThat(proposal.action().at("/checks/0/evidence/0/sourceId").asString())
                .isEqualTo("answer-1");
        assertThat(proposal.claims().size()).isZero();
        assertThatThrownBy(
                        () ->
                                binding.prepare(
                                        action(
                                                "RESPONSIBILITY",
                                                "SUPPORTED",
                                                evidence("E1", "我负责订单消费"),
                                                old)))
                .isInstanceOf(InterviewReviewRejected.class);

        candidate.put("action", "REVISE");
        assertThatThrownBy(() -> binding.prepare(candidate))
                .isInstanceOf(InterviewReviewRejected.class);
        ((ObjectNode) candidate.at("/checks/0")).put("nextAction", "查询个人职责记录");
        assertThat(binding.prepare(candidate).claims().size()).isZero();
    }

    @ParameterizedTest
    @ValueSource(
            strings = {
                "{}",
                "{\"claimIds\":[\"C2\"]}",
                "{\"claimIds\":[\"C1\",\"C1\"]}",
                "{\"claimIds\":[\"C1\"],\"assessment\":{}}",
                "{\"claimIds\":[1]}",
                "{\"claimIds\":[\"C1\"],\"claimText\":\"添加了未经核对的事实\"}"
            })
    void finalCannotInventDuplicateOrOverrideApprovedClaims(String draft) {
        var claims =
                binding.prepare(action("EXPRESSION", "SUPPORTED", evidence("E1", QUOTE))).claims();
        var result = json.readTree(draft);
        assertThatThrownBy(() -> InterviewClaimBinding.expand(result, claims))
                .isInstanceOf(InterviewReviewRejected.class);
        assertThat(result).isEqualTo(json.readTree(draft));
    }

    @Test
    void literalQuotesCannotProveTheInitialActionInterpretation() {
        var candidate = action("RESPONSIBILITY", "SUPPORTED", evidence("E1", "我负责订单消费"));
        String overclaim = "候选人独立实现并验证了订单链路的全部功能";
        ((ObjectNode) candidate.at("/checks/0")).put("claim", overclaim);
        var proposal = binding.prepare(candidate);
        var result = json.readTree("{\"claimIds\":[\"C1\"]}");
        InterviewClaimBinding.expand(result, proposal.claims());
        // 绑定可以阻止 FINAL 偷换主张，但原始判断是否超出引文仍需独立语义复核。
        assertThat(result.at("/assessment/detail/items/0/claimText").asString())
                .isEqualTo(overclaim);
        assertThat(result.at("/assessment/detail/items/0/limitation").asString())
                .contains("语义仍待复核");
    }

    @Test
    void emptySelectionLeavesAllDimensionsUnobserved() {
        var claims =
                binding.prepare(action("EXPRESSION", "SUPPORTED", evidence("E1", QUOTE))).claims();
        var result = json.readTree("{\"claimIds\":[]}");
        InterviewClaimBinding.expand(result, claims);
        assertThat(result.at("/assessment/detail/items")).isEmpty();
        InterviewOutputContract.completeSparseAssessment(result);
        assertThat(result.at("/assessment/detail/items")).hasSize(6);
        for (var item : result.at("/assessment/detail/items")) {
            assertThat(item.path("status").asString()).isEqualTo("NOT_OBSERVED");
            assertThat(item.path("claimStatus").asString()).isEqualTo("INSUFFICIENT");
        }
    }

    @Test
    void restoredDirectoryPreservesIdsAcrossRetrievalButCannotRestoreRevokedOrChangedSources() {
        var previous = binding.directory();
        var revoked =
                new AssessmentReference(
                        KEY,
                        1,
                        "KNOWLEDGE_EXCERPT",
                        KEY,
                        "1",
                        REFERENCE,
                        Sha256.hex(REFERENCE),
                        AssessmentResult.Normalization.RAW_UTF16,
                        AssessmentResult.Validity.REVOKED);
        assertThatThrownBy(() -> new InterviewClaimBinding(turns, List.of(revoked), previous))
                .isInstanceOf(RunFailureException.class);
        var added = reference("knowledge/order/chunk-2", "甲".repeat(800) + "队列重投");
        var restored = new InterviewClaimBinding(turns, List.of(added, refs.getFirst()), previous);
        var directory = restored.directory();
        for (var id : List.of("E1", "E2", "E3"))
            assertThat(directory.path(id)).isEqualTo(previous.path(id));
        assertThat(directory.at("/E4/offsetStart").asInt()).isZero();
        assertThat(directory.at("/E5/offsetStart").asInt()).isEqualTo(800);
        assertThatThrownBy(
                        () ->
                                restored.prepare(
                                        action(
                                                "TECHNICAL_CORRECTNESS",
                                                "INSUFFICIENT",
                                                evidence("E4", "队列重投"))))
                .isInstanceOf(InterviewReviewRejected.class);
        restored.prepare(action("TECHNICAL_CORRECTNESS", "INSUFFICIENT", evidence("E5", "队列重投")));

        assertThatThrownBy(() -> new InterviewClaimBinding(turns, List.of(), previous))
                .isInstanceOf(RunFailureException.class)
                .hasMessage("RUN_CHECKPOINT_INVALID");
        assertThatThrownBy(
                        () ->
                                new InterviewClaimBinding(
                                        turns, List.of(reference(KEY, "资料已更改")), previous))
                .isInstanceOf(RunFailureException.class);
        ((ObjectNode) previous.path("E2")).put("sourceKey", "knowledge/other/chunk-1");
        assertThatThrownBy(() -> new InterviewClaimBinding(turns, refs, previous))
                .isInstanceOf(RunFailureException.class);
    }
}
