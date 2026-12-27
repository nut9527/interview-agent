package cn.edu.whu.zhizhida.interview;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

import cn.edu.whu.zhizhida.ai.api.AiMode;
import cn.edu.whu.zhizhida.ai.api.ToolCallingChatClient;
import cn.edu.whu.zhizhida.common.Sha256;
import cn.edu.whu.zhizhida.common.StructuredOutput;
import cn.edu.whu.zhizhida.common.execution.RunFailureException;
import cn.edu.whu.zhizhida.interview.InterviewPromptBuilder.Layout;
import cn.edu.whu.zhizhida.interview.api.*;
import cn.edu.whu.zhizhida.interview.api.InterviewAgentState.*;
import cn.edu.whu.zhizhida.interview.api.InterviewPlanning.*;
import cn.edu.whu.zhizhida.interview.api.InterviewSession.InterviewTurn;
import cn.edu.whu.zhizhida.interview.domain.InterviewAgentPolicy;
import cn.edu.whu.zhizhida.interview.domain.InterviewTransitions;
import cn.edu.whu.zhizhida.interview.execution.InterviewEvidenceTools;
import java.util.EnumMap;
import java.util.List;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.EnumSource;
import org.springframework.test.util.ReflectionTestUtils;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.ObjectNode;

class InterviewPromptLayoutTest {
    static final String RULE = "仅在事务提交成功后确认消息。";
    static final String DOCUMENT = RULE + "其他业务说明不应带入评价。";
    static final String RETRIEVED = "超时后重新检查消息状态。";
    static final String ANSWER = "我在提交成功之后确认消息。";
    private static final String SCOPE = "核对资料覆盖范围";
    private static final String PROGRESS = "先判断上一问后是否有新事实";
    private static final String OBJECT = "边界题只在 condition 写输入变化";
    private static final String QUESTION = "只有选择 FOLLOW_UP 且本轮目标为 TEST_BOUNDARY 才写四字段对象";
    private final JsonMapper json = new JsonMapper();
    private final InterviewAgentPolicy policy = new InterviewAgentPolicy();

    InterviewRunModel model(Layout layout) {
        var client = mock(ToolCallingChatClient.class);
        when(client.configuration())
                .thenReturn(new ToolCallingChatClient.Config("fixture", "disabled", "v1"));
        var model =
                new InterviewRunModel(
                        client,
                        json,
                        null,
                        AiMode.MODEL,
                        mock(InterviewEvidenceTools.class),
                        InterviewPromptTemplates.defaults(),
                        "A1",
                        "phased-v2");
        ReflectionTestUtils.setField(model, "claimBindingEnabled", true);
        ReflectionTestUtils.setField(model, "promptLayout", layout);
        return model;
    }

    record Round(
            InterviewSession session,
            InterviewTransitions.PendingAnswer pending,
            InterviewAgentPolicy.Routing routing,
            String context,
            InterviewClaimBinding binding) {}

    // 三轮覆盖可追问、只能推进和必须结束，按真实动作演进检查点。
    List<Round> rounds(String first, String latest) {
        return rounds(List.of(first, ANSWER, latest), 3, Level.PARTIAL);
    }

    List<Round> rounds(List<String> answers, int total, Level firstLevel) {
        String content = DOCUMENT + "\n" + RETRIEVED;
        var doc =
                new KnowledgeSnapshot(
                        "doc",
                        "确认规则",
                        "合成资料",
                        1,
                        Sha256.hex(content),
                        content,
                        List.of(new KnowledgeSnapshot.Excerpt("chunk", "确认", 1, 1, DOCUMENT)));
        return rounds(answers, total, firstLevel, doc);
    }

    private List<Round> rounds(
            List<String> answers, int total, Level firstLevel, KnowledgeSnapshot doc) {
        var training =
                new InterviewTraining(InterviewTraining.Topic.PROJECT, null, null, List.of(doc));
        var state =
                policy.adaptivePlan(
                        policy.trainingPlan(
                                training,
                                new InterviewPlanningContext(
                                        "", List.of(), List.of(), List.of(), ""),
                                "model",
                                List.of(),
                                null));
        var session =
                new InterviewSession(
                        "fixture",
                        "Java 后端",
                        null,
                        "",
                        null,
                        null,
                        "",
                        InterviewMode.PROJECT_DEEP_DIVE,
                        total,
                        null,
                        InterviewState.WAITING_ANSWER,
                        1,
                        List.of(new InterviewTurn("interviewer", "什么时候确认消息？")));
        var rounds = new java.util.ArrayList<Round>();
        for (int n = 1; n <= answers.size(); n++) {
            session = session.withAgent(state);
            var route = policy.routing(state, n, total);
            String answer = answers.get(n - 1);
            var pending =
                    (InterviewTransitions.PendingAnswer)
                            new InterviewTransitions().answer(session, answer, "request-" + n, n);
            var binding =
                    new InterviewClaimBinding(
                            pending.turns(),
                            InterviewAssessmentSources.references(1, training),
                            json.createObjectNode());
            rounds.add(
                    new Round(
                            session,
                            pending,
                            route,
                            InterviewAgentContext.encode("项目经历", state, route),
                            binding));
            if (n == answers.size()) break;
            String target = n == 1 ? route.current().id() : route.eligibleNext().getFirst().id();
            var level = n == 1 ? firstLevel : Level.PARTIAL;
            var decision =
                    new Decision(
                            level,
                            level == Level.INSUFFICIENT ? answer : ANSWER,
                            "重试路径待核实",
                            n == 1 ? Action.FOLLOW_UP : Action.ADVANCE,
                            target,
                            "需要补充具体记录",
                            "复现超时",
                            n == 1 ? Probe.EVIDENCE : Probe.OPENING,
                            "核实重试",
                            target,
                            new Focus(
                                    Dimension.CAUSAL_EXPLANATION,
                                    Scenario.FAILURE,
                                    "验证重试" + n,
                                    "失败时序"));
            state = policy.advance(state, n, total, answer, decision);
            session = pending.complete("反馈" + n, "故障路径" + n + "如何重试？", "");
        }
        return rounds;
    }

    ObjectNode action(InterviewRunModel model, Round round) {
        var messages =
                model.phaseMessages(
                        round.session(),
                        round.pending(),
                        round.context(),
                        json.createObjectNode().put("canary", "ONLY_ACTION"),
                        "ACTION",
                        round.binding());
        var cp = json.createObjectNode();
        cp.set("messages", json.valueToTree(messages));
        cp.putObject("approvedClaims");
        cp.putArray("evidenceHistory");
        return cp;
    }

    JsonNode input(JsonNode cp) {
        String user = cp.at("/messages/1/content").asString();
        return json.readTree(user.substring(0, user.indexOf("\n本场证据目录：")));
    }

    JsonNode controls(JsonNode cp) {
        String text = cp.at("/messages/2/content").asString();
        return json.readTree(text.substring(text.lastIndexOf("{\"finalRoundControls\"")))
                .path("finalRoundControls");
    }

    String repair(InterviewRunModel model, Round round, JsonNode cp) {
        return model.finalRepairPrompt(
                InterviewReviewRejected.boundClaims(),
                false,
                round.pending(),
                round.context(),
                cp.path("evidenceReview"),
                true,
                cp.get("followUpTarget"));
    }

    @Test
    void historyAliasesAreOnlyAppliedToActionAndReappliedAfterRetrieval() {
        String left = "# 采集终端直传\n按偏移量续传。";
        String right = "# 浏览器分片续传\n校对已收分片列表。";
        String text = left + "\n\n" + right;
        var doc =
                new KnowledgeSnapshot(
                        "sync",
                        "上传说明",
                        "上传.md",
                        1,
                        Sha256.hex(text),
                        text,
                        List.of(new KnowledgeSnapshot.Excerpt("one", "采集终端直传", 1, 2, left)));
        var round = rounds(List.of("网页上我会先取得分片号。"), 3, Level.PARTIAL, doc).getFirst();
        var model = model(Layout.HISTORY);
        var cp = action(model, round);
        assertThat(input(action(model(Layout.CONTEXTUAL), round)).has("answerScope")).isFalse();
        assertThat(input(cp).at("/answerScope/section").asString()).isEqualTo("网页");
        assertThat(input(cp).at("/answerScope/matchingExcerptIds").toString()).isEqualTo("[]");
        assertThat(input(cp).toString()).doesNotContain("按偏移量", "校对已收", "浏览器分片续传");
        var receipt =
                new KnowledgeSnapshot.Reference(
                        doc.id(),
                        doc.title(),
                        doc.version(),
                        doc.sha256(),
                        List.of(new KnowledgeSnapshot.Excerpt("two", "浏览器分片续传", 4, 5, right)));
        var refs =
                InterviewAssessmentSources.references(
                        1, round.session().agent().training(), List.of(receipt));
        var bound =
                new InterviewClaimBinding(
                        round.pending().turns(), refs, round.binding().directory());
        model.projectRetrievedSources(
                1,
                round.session(),
                round.pending(),
                round.context(),
                List.of(receipt),
                cp.withArray("messages"),
                bound);
        assertThat(input(cp).at("/answerScope/matchingExcerptIds").toString())
                .isEqualTo("[\"E3\"]");
        assertThat(input(cp).toString()).contains("校对已收").doesNotContain("按偏移量");
        model.enterFinal(cp, round.session(), round.pending(), round.context(), bound);
        assertThat(cp.path("messages").toString()).doesNotContain("校对已收", "按偏移量", "answerScope");
    }

    @Test
    void contextualActionUsesTheSameBranchBeforeAndAfterRetrievalAndDropsItInFinal() {
        String first = "# 普通交易\n每月核对一次。";
        String second = "# 紧急交易重试\n每小时核对一次。";
        String text = first + "\n\n" + second;
        var doc =
                new KnowledgeSnapshot(
                        "doc",
                        "交易规则",
                        "交易.md",
                        1,
                        Sha256.hex(text),
                        text,
                        List.of(new KnowledgeSnapshot.Excerpt("one", "普通交易", 1, 2, first)));
        var round = rounds(List.of("我负责的是紧急交易，确认前先核对。"), 3, Level.PARTIAL, doc).getFirst();
        var model = model(Layout.CONTEXTUAL);
        var cp = action(model, round);
        assertThat(input(cp).at("/answerScope/section").asString()).isEqualTo("紧急交易");
        assertThat(input(cp).at("/answerScope/matchingExcerptIds").toString()).isEqualTo("[]");
        assertThat(input(cp).toString()).doesNotContain("每月核对", "每小时核对", "紧急交易重试");
        assertThat(input(action(model(Layout.SCOPED_PREFIX), round)).has("answerScope")).isFalse();
        var receipt =
                new KnowledgeSnapshot.Reference(
                        doc.id(),
                        doc.title(),
                        doc.version(),
                        doc.sha256(),
                        List.of(new KnowledgeSnapshot.Excerpt("two", "紧急交易重试", 4, 5, second)));
        var refs =
                InterviewAssessmentSources.references(
                        1, round.session().agent().training(), List.of(receipt));
        var refreshed =
                new InterviewClaimBinding(
                        round.pending().turns(), refs, round.binding().directory());
        model.projectRetrievedSources(
                1,
                round.session(),
                round.pending(),
                round.context(),
                List.of(receipt),
                cp.withArray("messages"),
                refreshed);
        assertThat(input(cp).at("/answerScope/matchingExcerptIds").toString())
                .isEqualTo("[\"E3\"]");
        assertThat(input(cp).toString()).contains("每小时核对").doesNotContain("每月核对");
        model.enterFinal(cp, round.session(), round.pending(), round.context(), refreshed);
        assertThat(cp.path("messages").toString()).doesNotContain("每小时核对", "每月核对", "answerScope");
    }

    @ParameterizedTest
    @EnumSource(Layout.class)
    void templatesNeverOverrideTheCurrentRoundOrGrantedActions(Layout layout) {
        var model = model(layout);
        String firstAction = null, firstFinal = null;
        for (var round : rounds(ANSWER, ANSWER)) {
            var cp = action(model, round);
            var action = cp.at("/messages/0/content").asString();
            var request = input(cp);
            var route = round.routing();
            var n = round.pending().answeredCount();
            var active =
                    layout == Layout.PREFIX || layout == Layout.RECOVERY
                            ? "agentRouting"
                            : "agentCheckpoint";
            assertThat(request.path(active).path("activeCompetencyId").asString())
                    .isEqualTo(route.current().id());
            assertThat(request.at("/agentRouting/remainingRounds").asInt()).isEqualTo(3 - n);
            assertThat(request.at("/agentRouting/allowedActions"))
                    .isEqualTo(json.valueToTree(route.allowedActions()));
            assertThat(request.at("/agentRouting/allowedProbes"))
                    .isEqualTo(json.valueToTree(route.allowedProbes()));
            model.enterFinal(
                    cp, round.session(), round.pending(), round.context(), round.binding());
            var system = cp.at("/messages/0/content").asString();
            var last = cp.at("/messages/2/content").asString();
            var controls = controls(cp);
            assertThat(controls.path("answeredRound").asInt()).isEqualTo(n);
            assertThat(controls.path("finalRound").asBoolean()).isEqualTo(n == 3);
            assertThat(controls.path("allowedActions"))
                    .isEqualTo(request.at("/agentRouting/allowedActions"));
            assertThat(controls.path("allowedProbes"))
                    .isEqualTo(request.at("/agentRouting/allowedProbes"));
            assertThat(controls.has("advanceIds"))
                    .isEqualTo(route.allowedActions().contains(Action.ADVANCE));
            if (controls.has("advanceIds"))
                assertThat(
                                controls.path("advanceIds")
                                        .valueStream()
                                        .map(JsonNode::asString)
                                        .toList())
                        .isEqualTo(route.eligibleNext().stream().map(Competency::id).toList());
            var expectedRouting = (ObjectNode) request.path("agentRouting").deepCopy();
            if (layout.actionLayout() != layout.finalLayout())
                expectedRouting.set(
                        "activeCompetencyId", request.at("/agentCheckpoint/activeCompetencyId"));
            assertThat(input(cp).path("agentRouting")).isEqualTo(expectedRouting);
            if (layout == Layout.LEGACY) {
                assertThat(system).contains(request.at("/agentRouting/allowedActions").toString());
                assertThat(last).contains(InterviewDecisionContract.BOUND_CONTROLS);
            } else {
                assertThat(system)
                        .contains(
                                InterviewDecisionContract.BOUND_CONTROLS,
                                "agentRouting.allowedActions",
                                "finalRound=true only",
                                "finalRound=false only",
                                "claimIds",
                                "when finalRound=true omit only action, nextCompetencyId and probe");
                if (layout.actionLayout() != Layout.LEGACY)
                    assertThat(action)
                            .contains(
                                    "finalRound=false", "agentRouting.allowedActions", "FOLLOW_UP");
                assertThat(last).doesNotContain(InterviewDecisionContract.BOUND_CONTROLS);
                if (n == 1) {
                    firstAction = action;
                    firstFinal = system;
                } else {
                    if (layout.actionLayout() != Layout.LEGACY)
                        assertThat(action).isEqualTo(firstAction);
                    assertThat(system).isEqualTo(firstFinal);
                }
            }
        }
    }

    @ParameterizedTest
    @EnumSource(
            value = Layout.class,
            names = {"PREFIX", "RECOVERY"})
    void prefixAppendsHistoryAtItsOwnFeedbackWithoutChangingControlOrCheckpoint(Layout layout) {
        var prefix = model(layout);
        var rules = model(Layout.RULES);
        String prior = null;
        for (var round : rounds(ANSWER, ANSWER)) {
            var before = json.writeValueAsString(round.session());
            var reordered = input(action(prefix, round));
            var original = input(action(rules, round));
            assertThat(reordered.toString())
                    .doesNotContain("requestId")
                    .containsSubsequence(
                            "\"agentCheckpoint\"", "\"transcript\"", "\"agentRouting\"");
            assertThat(reordered.at("/agentCheckpoint/plan"))
                    .isEqualTo(original.at("/agentCheckpoint/plan"));
            if (prior != null) assertThat(reordered.toString()).startsWith(prior);
            var turns = reordered.path("transcript");
            var text = reordered.toString();
            prior =
                    text.substring(
                            0, text.indexOf(turns.toString()) + turns.toString().length() - 1);
            for (var name : List.of("digest", "planningHistory", "routingDecisions")) {
                assertThat(reordered.path("untrustedEvidence").has(name)).isFalse();
                for (int i = 0; i < round.pending().answeredCount() - 1; i++)
                    assertThat(turns.path(3 * i + 2).path(name))
                            .isEqualTo(original.path("untrustedEvidence").path(name).path(i));
            }
            assertThat(json.writeValueAsString(round.session())).isEqualTo(before);
            assertThat(round.pending().turns().getLast().requestId()).isNotNull();
        }
    }

    @ParameterizedTest
    @EnumSource(Layout.class)
    void truncationKeepsTheLatestOriginalAndItsUtf16Anchor(Layout layout) {
        var model = model(layout);
        String first = ANSWER + "旧".repeat(800);
        String latest = "补".repeat(1500) + "😄\r\n" + ANSWER;
        var round = rounds(first, latest).getLast();
        var cp = action(model, round);
        var data = input(cp);
        assertThat(data.at("/transcript/1/content").asString())
                .isEqualTo(first.substring(0, 600) + "（历史内容已截断）");
        assertThat(data.at("/transcript/7/content").asString()).isEqualTo(latest);
        assertThat(round.pending().turns().get(1).content()).isEqualTo(first);
        assertThat(data.at("/evidenceCatalog/0/answerRound").asInt()).isEqualTo(3);
        var quote =
                json.createObjectNode()
                        .put("anchorId", round.binding().directory().at("/E1/anchorId").asString())
                        .put("quote", ANSWER);
        InterviewCitationAnchors.locate(
                quote,
                "answer",
                InterviewCitationAnchors.catalog(round.pending().turns(), List.of()));
        assertThat(quote.path("offsetStart").asInt()).isEqualTo(latest.indexOf(ANSWER));
        assertThat(quote.path("offsetEnd").asInt()).isEqualTo(latest.length());
        model.enterFinal(cp, round.session(), round.pending(), round.context(), round.binding());
        assertThat(input(cp).at("/transcript/7/content").asString()).isEqualTo(latest);
        assertThat(controls(cp).has("untrustedLatestAnswer")).isFalse();
        var oversized = rounds(ANSWER, "长".repeat(30001)).getLast();
        assertThatThrownBy(() -> action(model, oversized))
                .isInstanceOf(StructuredOutput.FieldValidationException.class);
    }

    @ParameterizedTest
    @EnumSource(Layout.class)
    void finalReceivesOnlyTheVerifiedRuleAndClaimAfterToolProjection(Layout layout) {
        var model = model(layout);
        var round = rounds(ANSWER, ANSWER).getFirst();
        var cp = action(model, round);
        var messages = cp.withArray("messages");
        messages.addObject().put("role", "tool").put("content", "RAW_TOOL");
        model.projectRetrievedSources(
                1,
                round.session(),
                round.pending(),
                round.context(),
                List.of(),
                messages,
                round.binding());
        assertThat(messages.toString()).contains(DOCUMENT, "ONLY_ACTION", "RAW_TOOL");
        var check = json.createObjectNode().put("action", "COMPLETE");
        var references =
                check.putArray("checks")
                        .addObject()
                        .put("dimension", "TECHNICAL_CORRECTNESS")
                        .put("status", "SUPPORTED")
                        .put("claim", "UNVERIFIED_PARAPHRASE")
                        .putArray("evidence");
        references.addObject().put("evidenceId", "E1").put("quote", ANSWER);
        references.addObject().put("evidenceId", "E2").put("quote", RULE);
        var proposal = round.binding().prepare(check);
        cp.set("approvedClaims", proposal.claims());
        cp.set("evidenceReview", proposal.action());
        cp.withArray("evidenceHistory").add(proposal.action());
        model.enterFinal(cp, round.session(), round.pending(), round.context(), round.binding());
        assertThat(cp.path("messages").toString())
                .contains("C1", RULE, "checkedRules")
                .doesNotContain(DOCUMENT, "UNVERIFIED_PARAPHRASE", "RAW_TOOL", "ONLY_ACTION");
        assertThat(input(cp).has("evidenceCatalog")).isFalse();
        assertThat(input(cp).path("untrustedEvidence").has("knowledgeReferences")).isFalse();
        assertThat(controls(cp).at("/followUpTarget/mode").asString()).isEqualTo("TEST_BOUNDARY");
        for (var text :
                List.of(cp.at("/messages/2/content").asString(), repair(model, round, cp))) {
            boolean recovery = layout.finalLayout() == Layout.RECOVERY || layout == Layout.HISTORY;
            assertThat(text.contains("subject 只留一个对象")).isEqualTo(recovery);
            assertThat(text.contains("predicate 只写一个可判定的结果")).isEqualTo(recovery);
            assertThat(text.contains(OBJECT)).isEqualTo(layout == Layout.QUALITY);
            assertThat(text.contains(QUESTION)).isEqualTo(layout == Layout.QUALITY);
        }
        assertThat(repair(model, round, cp))
                .contains("TEST_BOUNDARY", RULE)
                .doesNotContain(
                        DOCUMENT, "UNVERIFIED_PARAPHRASE", "RAW_TOOL", "ONLY_ACTION", SCOPE);
    }

    @Test
    void qualityKeepsHybridProjectionsAndRequiresBothSidesOfATechnicalJudgment() {
        assertThat(Layout.QUALITY.actionLayout()).isEqualTo(Layout.LEGACY);
        assertThat(Layout.QUALITY.finalLayout()).isEqualTo(Layout.RECOVERY);
        var quality = model(Layout.QUALITY);
        var hybrid = model(Layout.HYBRID);
        assertThat(hybrid.boundActionRepair())
                .isEqualTo(InterviewDecisionContract.BOUND_ACTION_REPAIR);
        assertThat(quality.boundActionRepair()).isEqualTo(InterviewDecisionContract.CHECK_REPAIR);
        assertThat(quality.boundActionRepair().formatted("检查失败"))
                .contains("检查失败", "evidenceId", "CONTRADICTED", "E1", "资料反证", "INSUFFICIENT");
        for (var round : rounds(ANSWER, ANSWER)) {
            var cp = action(quality, round);
            var previous = action(hybrid, round);
            assertThat(input(cp)).isEqualTo(input(previous));
            assertThat(cp.at("/messages/0/content").asString())
                    .startsWith(InterviewDecisionContract.CHECK_IMPLEMENTATION)
                    .contains(
                            "search_knowledge",
                            "CONTRADICTED",
                            "E1 和独立资料",
                            "INSUFFICIENT",
                            "evidence=[]")
                    .doesNotContain(SCOPE);
            quality.enterFinal(
                    cp, round.session(), round.pending(), round.context(), round.binding());
            hybrid.enterFinal(
                    previous, round.session(), round.pending(), round.context(), round.binding());
            assertThat(input(cp)).isEqualTo(input(previous));
            assertThat(controls(cp)).isEqualTo(controls(previous));
            assertThat(cp.at("/messages/0/content").asString())
                    .startsWith(previous.at("/messages/0/content").asString())
                    .contains("approvedClaims", "优先在 claimIds 选择适用的技术判断", "与资料矛盾的主张")
                    .doesNotContain(OBJECT, QUESTION);
            for (String text :
                    List.of(cp.at("/messages/2/content").asString(), repair(quality, round, cp))) {
                assertThat(text).doesNotContain(OBJECT);
                if (round.pending().finalRound())
                    assertThat(text)
                            .doesNotContain(QUESTION)
                            .contains("省略 nextQuestion", "关闭 agentDecision 后仍在 result 内");
                else
                    assertThat(text)
                            .contains(QUESTION, "包括 ADVANCE", "一个问句字符串", "恰好一个问号")
                            .doesNotContain("末轮 result 只写");
                assertThat(text).doesNotContain("上次 JSON 无法解析");
            }
            var syntax =
                    new InterviewReviewRejected(
                            "invalid",
                            cn.edu.whu.zhizhida.common.StructuredOutput.RejectionReason
                                    .INVALID_JSON,
                            "$");
            for (var layout : List.of(Layout.HYBRID, Layout.QUALITY)) {
                var feedback =
                        model(layout)
                                .finalRepairPrompt(
                                        syntax,
                                        false,
                                        round.pending(),
                                        round.context(),
                                        cp.path("evidenceReview"),
                                        true,
                                        cp.get("followUpTarget"));
                assertThat(feedback.contains("上次 JSON 无法解析")).isEqualTo(layout == Layout.QUALITY);
                assertThat(feedback).contains("claimIds");
            }
        }
    }

    @Test
    void qualityDoesNotReplaceGoalMaterialOrContrastActionInstructions() {
        var model = model(Layout.QUALITY);
        var round = rounds(ANSWER, ANSWER).getFirst();
        for (String key : List.of("materialAnalysis", "followUpGoals")) {
            var manifest = json.createObjectNode();
            manifest.putObject(key);
            var messages =
                    model.phaseMessages(
                            round.session(),
                            round.pending(),
                            round.context(),
                            manifest,
                            "ACTION",
                            round.binding());
            assertThat(messages.getFirst().path("content").asString())
                    .contains("先核对候选人声明的具体实现")
                    .doesNotContain("两种都必须同时摘录 E1 和独立资料");
        }
        ReflectionTestUtils.setField(model, "evidenceContrastEnabled", true);
        assertThat(action(model, round).at("/messages/0/content").asString())
                .startsWith(InterviewDecisionContract.CONTRAST_ACTION);
        assertThat(model.boundActionRepair())
                .isEqualTo(InterviewDecisionContract.BOUND_ACTION_REPAIR);
    }

    @Test
    void hybridKeepsLegacyActionThroughToolRefreshAndUsesRecoveryForBoundFinalAndRepair() {
        var legacy = model(Layout.LEGACY);
        var hybrid = model(Layout.HYBRID);
        var recovery = model(Layout.RECOVERY);
        for (var round : rounds(ANSWER, ANSWER)) {
            var original = action(legacy, round);
            var actual = action(hybrid, round);
            var candidate = action(recovery, round);
            assertThat(actual.path("messages")).isEqualTo(original.path("messages"));
            assertThat(input(actual).toString()).doesNotContain(RETRIEVED);

            // 将新检索到的第二段加入目录，不能只比对未发生变化的空回填。
            var training = round.session().agent().training();
            var doc = training.knowledge().getFirst();
            var verified =
                    List.of(
                            new KnowledgeSnapshot.Reference(
                                    doc.id(),
                                    doc.title(),
                                    doc.version(),
                                    doc.sha256(),
                                    List.of(
                                            new KnowledgeSnapshot.Excerpt(
                                                    "retry", "超时", 2, 2, RETRIEVED))));
            var binding =
                    new InterviewClaimBinding(
                            round.pending().turns(),
                            InterviewAssessmentSources.references(1, training, verified),
                            round.binding().directory());
            for (var model : List.of(legacy, hybrid, recovery)) {
                var cp = model == legacy ? original : model == hybrid ? actual : candidate;
                var messages = cp.withArray("messages");
                messages.addObject()
                        .put("role", "tool")
                        .put("tool_call_id", "search-1")
                        .put("content", "RAW_TOOL");
                model.projectRetrievedSources(
                        1,
                        round.session(),
                        round.pending(),
                        round.context(),
                        verified,
                        messages,
                        binding);
                cp.putObject("evidenceReview").put("action", "COMPLETE");
            }
            assertThat(actual.path("messages")).isEqualTo(original.path("messages"));
            assertThat(input(actual).path("evidenceCatalog").toString()).contains(RETRIEVED);
            assertThat(actual.at("/messages/2/tool_call_id").asString()).isEqualTo("search-1");

            hybrid.enterFinal(actual, round.session(), round.pending(), round.context(), binding);
            recovery.enterFinal(
                    candidate, round.session(), round.pending(), round.context(), binding);
            assertThat(actual.path("messages")).isEqualTo(candidate.path("messages"));
            assertThat(actual.path("messages").toString())
                    .doesNotContain(RETRIEVED, DOCUMENT, "RAW_TOOL", "ONLY_ACTION");
            assertThat(repair(hybrid, round, actual))
                    .isEqualTo(repair(recovery, round, candidate))
                    .doesNotContain(RETRIEVED, DOCUMENT, "RAW_TOOL", "ONLY_ACTION");
        }
    }

    @Test
    void recoveryScopesSearchToBoundKnowledgeActionsAndKeepsThePrefixProjection() {
        var model = model(Layout.RECOVERY);
        var prefix = model(Layout.PREFIX);
        var round = rounds(ANSWER, ANSWER).getFirst();
        var cp = action(model, round);
        var old = action(prefix, round);
        var guidance = cp.at("/messages/0/content").asString();
        assertThat(guidance)
                .startsWith(old.at("/messages/0/content").asString())
                .containsSubsequence(
                        SCOPE,
                        "只发原生 tool_calls",
                        "search_knowledge",
                        "不能返回 COMPLETE",
                        "已有适用原文",
                        "不要重复搜索");
        assertThat(input(cp)).isEqualTo(input(old));
        for (String key : List.of("materialAnalysis", "followUpGoals")) {
            var manifest = json.createObjectNode();
            manifest.putObject(key);
            var messages =
                    model.phaseMessages(
                            round.session(),
                            round.pending(),
                            round.context(),
                            manifest,
                            "ACTION",
                            round.binding());
            assertThat(messages.getFirst().path("content").asString()).doesNotContain(SCOPE);
        }
        for (String phase : List.of("ACTION", "FINAL")) {
            for (var pending : java.util.Arrays.asList(null, round.pending())) {
                var messages =
                        model.phaseMessages(
                                round.session(),
                                pending,
                                round.context(),
                                json.createObjectNode(),
                                phase);
                assertThat(messages)
                        .isEqualTo(
                                prefix.phaseMessages(
                                        round.session(),
                                        pending,
                                        round.context(),
                                        json.createObjectNode(),
                                        phase));
            }
        }
    }

    @Test
    void recoveryRestatesOnlyTheCurrentFieldsNextToControlsIncludingOnRepair() {
        var model = model(Layout.RECOVERY);
        for (var round : rounds(ANSWER, ANSWER)) {
            var cp = action(model, round);
            model.enterFinal(
                    cp, round.session(), round.pending(), round.context(), round.binding());
            assertThat(cp.at("/messages/0/content").asString())
                    .doesNotContain(SCOPE, "本轮继续。", "本轮已结束。", PROGRESS);
            for (String text :
                    List.of(cp.at("/messages/2/content").asString(), repair(model, round, cp))) {
                assertThat(text).doesNotContain(DOCUMENT, SCOPE, PROGRESS, "ONLY_ACTION");
                if (round.pending().finalRound()) {
                    assertThat(text)
                            .containsSubsequence(
                                    "本轮已结束。",
                                    "省略 action、nextCompetencyId、probe",
                                    "写 finalSummary",
                                    "省略 nextQuestion",
                                    "finalRoundControls")
                            .doesNotContain("本轮继续。");
                } else {
                    assertThat(text)
                            .containsSubsequence(
                                    "本轮继续。",
                                    "level、evidence、gap、action、nextCompetencyId",
                                    "probe",
                                    "action 必填",
                                    "nextQuestion",
                                    "finalRoundControls")
                            .doesNotContain("本轮已结束。");
                }
            }
        }
    }

    @ParameterizedTest
    @EnumSource(
            value = Layout.class,
            names = {
                "RECOVERY",
                "HYBRID",
                "QUALITY",
                "SCOPED",
                "SCOPED_PREFIX",
                "CONTEXTUAL",
                "HISTORY"
            })
    void recoveryOnlySuggestsSwitchingAfterAnUnresolvedProbeWithAuthorizedOptions(Layout layout) {
        var model = model(layout);
        var unknown = List.of("我记不清了。", "还是想不起来。");
        var unresolved = rounds(unknown, 4, Level.INSUFFICIENT);
        var second = unresolved.getLast();
        var partial = rounds(List.of(ANSWER, unknown.getLast()), 4, Level.PARTIAL).getLast();
        // 还剩八轮而只余一个未覆盖能力，真实路由禁止提前切换。
        var restricted = rounds(unknown, 10, Level.INSUFFICIENT).getLast();
        assertThat(restricted.routing().allowedActions()).containsExactly(Action.FOLLOW_UP);
        for (var round : List.of(unresolved.getFirst(), second, partial, restricted)) {
            var cp = action(model, round);
            cp.putObject("evidenceReview").put("action", "COMPLETE");
            model.enterFinal(
                    cp, round.session(), round.pending(), round.context(), round.binding());
            var controls = controls(cp);
            assertThat(controls.at("/followUpTarget/mode").asString()).isEqualTo("FIND_FACT");
            assertThat(controls.has("advanceIds")).isEqualTo(round != restricted);
            assertThat(controls.has("previousProbeUnresolved")).isEqualTo(round == second);
            for (String text :
                    List.of(cp.at("/messages/2/content").asString(), repair(model, round, cp))) {
                if (round == second) {
                    assertThat(controls.path("previousProbeUnresolved").asBoolean()).isTrue();
                    assertThat(text)
                            .containsSubsequence(
                                    PROGRESS,
                                    "无新增事实",
                                    "优先 ADVANCE",
                                    "advanceIds",
                                    "OPENING",
                                    "仅在选择 FOLLOW_UP 后",
                                    "finalRoundControls");
                } else assertThat(text).doesNotContain(PROGRESS);
            }
        }
    }

    @Test
    void prefixBudgetFallbackPreservesArraysAndOmitsAllRequestIds() {
        var round = rounds(ANSWER, ANSWER).getLast();
        var turns = round.pending().turns();
        var stripped =
                turns.stream().map(t -> new InterviewTurn(t.speaker(), t.content())).toList();
        var builder = new InterviewPromptBuilder(json);
        // 基础形态刚好达 30k。两个历史反馈分别挂载三类摘要会多出 JSON 键，触发回退。
        var base =
                builder.boundReviewInput(
                        "Java",
                        round.context(),
                        stripped,
                        3,
                        true,
                        node -> node.put("padding", ""),
                        Layout.RULES);
        String padding = "测".repeat(30000 - base.user().length());
        var result =
                builder.boundReviewInput(
                        "Java",
                        round.context(),
                        turns,
                        3,
                        true,
                        node -> node.put("padding", padding),
                        Layout.PREFIX);
        assertThat(result.user()).hasSize(30000).doesNotContain("requestId", "contextTruncated");
        var input = json.readTree(result.user());
        assertThat(input.at("/untrustedEvidence/digest").size()).isEqualTo(2);
        assertThat(input.at("/transcript/7/content").asString()).isEqualTo(ANSWER);
        assertThat(input.at("/agentRouting/allowedActions/0").asString()).isEqualTo("FINISH");
    }

    @Test
    void truncatedHistoryIsNotAttachedToTheWrongFeedback() {
        var round = rounds(ANSWER, ANSWER).getLast();
        var turns = round.pending().turns();
        var partial =
                new InterviewPromptBuilder(json)
                        .boundReviewInput(
                                "Java",
                                round.context(),
                                turns.subList(3, turns.size()),
                                3,
                                true,
                                round.binding()::project,
                                Layout.PREFIX);
        var input = json.readTree(partial.user());
        for (String key : List.of("digest", "planningHistory", "routingDecisions")) {
            assertThat(input.path("untrustedEvidence").path(key).size()).isEqualTo(2);
            assertThat(input.at("/transcript/2").has(key)).isFalse();
        }
    }

    @Test
    void scopedFinalKeepsQualityControlsAndShortensTheVariableFollowUpAndRepair() {
        var quality = model(Layout.QUALITY);
        var candidate = model(Layout.SCOPED);
        for (var round : rounds(ANSWER, ANSWER)) {
            var before = action(quality, round);
            var after = action(candidate, round);
            for (var cp : List.of(before, after)) {
                cp.putObject("evidenceReview").put("action", "COMPLETE");
                var instance = cp == before ? quality : candidate;
                instance.enterFinal(
                        cp, round.session(), round.pending(), round.context(), round.binding());
            }
            assertThat(input(after)).isEqualTo(input(before));
            assertThat(controls(after)).isEqualTo(controls(before));
            assertThat(after.at("/messages/0/content").asString())
                    .startsWith(before.at("/messages/0/content").asString());
            if (round.pending().finalRound()) {
                assertThat(after.at("/messages/2/content").asString())
                        .contains("省略 nextQuestion", "末轮 result 只写");
            } else if (round.routing().allowedActions().contains(Action.FOLLOW_UP)) {
                assertThat(after.at("/messages/2/content").asString())
                        .contains("action 必填", "FIND_FACT")
                        .hasSizeLessThan(before.at("/messages/2/content").asString().length());
                assertThat(repair(candidate, round, after))
                        .contains("action 必填", "FIND_FACT")
                        .hasSizeLessThan(repair(quality, round, before).length());
            }
        }
    }

    @Test
    void sharedPrefixKeepsTheEntireQualitySystemAndFirstUserMessageForAllFinalModes() {
        var steps = rounds(ANSWER, ANSWER);
        var models = new EnumMap<Layout, InterviewRunModel>(Layout.class);
        for (var layout : List.of(Layout.QUALITY, Layout.SCOPED, Layout.SCOPED_PREFIX))
            models.put(layout, model(layout));
        for (var mode :
                List.of("FIND_FACT", "ASK_PRACTICE", "RECONCILE", "TEST_BOUNDARY", "FINISH")) {
            var round = mode.equals("FINISH") ? steps.getLast() : steps.getFirst();
            var messages = new EnumMap<Layout, JsonNode>(Layout.class);
            for (var layout : models.keySet()) {
                var instance = models.get(layout);
                var cp = action(instance, round);
                var check = json.createObjectNode().put("action", "COMPLETE");
                var checks = check.putArray("checks");
                if (!mode.equals("FIND_FACT")) {
                    var evidence =
                            checks.addObject()
                                    .put("dimension", "TECHNICAL_CORRECTNESS")
                                    .put(
                                            "status",
                                            mode.equals("RECONCILE") ? "CONTRADICTED" : "SUPPORTED")
                                    .put("claim", "ONLY_ACTION")
                                    .putArray("evidence");
                    if (!mode.equals("ASK_PRACTICE"))
                        evidence.addObject().put("evidenceId", "E1").put("quote", ANSWER);
                    evidence.addObject().put("evidenceId", "E2").put("quote", RULE);
                }
                var proposal = round.binding().prepare(check);
                cp.set("approvedClaims", proposal.claims());
                cp.set("evidenceReview", proposal.action());
                cp.withArray("evidenceHistory").add(proposal.action());
                instance.enterFinal(
                        cp, round.session(), round.pending(), round.context(), round.binding());
                if (!round.pending().finalRound())
                    assertThat(controls(cp).at("/followUpTarget/mode").asString()).isEqualTo(mode);
                else assertThat(controls(cp).has("followUpTarget")).isFalse();
                assertThat(cp.path("messages").toString())
                        .doesNotContain("ONLY_ACTION", "answerScope", "evidenceCatalog");
                messages.put(layout, cp);
            }
            var before = messages.get(Layout.QUALITY);
            var after = messages.get(Layout.SCOPED_PREFIX);
            assertThat(after.at("/messages/0")).isEqualTo(before.at("/messages/0"));
            assertThat(after.at("/messages/1")).isEqualTo(before.at("/messages/1"));
            assertThat(controls(after)).isEqualTo(controls(before));
            int source = before.at("/messages/2/content").asString().length();
            int reduced = after.at("/messages/2/content").asString().length();
            if (round.pending().finalRound()) assertThat(reduced).isEqualTo(source);
            else assertThat(reduced).isLessThan(source);
            System.out.printf(
                    "scope-probe %s %d %d %d%n",
                    mode,
                    source,
                    messages.get(Layout.SCOPED).at("/messages/2/content").asString().length(),
                    reduced);
        }
    }

    @Test
    void checkpointsRequireTheSameLayoutEvenWhenTheOtherTemplatesAreIdentical() {
        var saved = new EnumMap<Layout, String>(Layout.class);
        for (var layout : Layout.values()) saved.put(layout, model(layout).configuration());
        var legacy = json.readTree(saved.get(Layout.LEGACY));
        assertThat(legacy.path("claimBinding").has("layout")).isFalse();
        // 本次修正只改问句拒绝后的提示，沿用 LEGACY 默认布局。历史配置的拒接另测。
        assertThat(legacy.at("/claimBinding/templateSha256").asString())
                .isEqualTo("a78d3cb4258cba124900567e8f26520cdd0f34a720d3655afa0bcad1e3c09637");
        var prefix = json.readTree(saved.get(Layout.PREFIX));
        assertThat(prefix.at("/claimBinding/templateSha256").asString())
                .isEqualTo("07c865f59309c561200cf16029efc6b07b2ed7f81850d443cde502928a0ff52c");
        assertThat(
                        json.readTree(saved.get(Layout.HYBRID))
                                .at("/claimBinding/templateSha256")
                                .asString())
                .isEqualTo("6ed78a68c67c062b8a92a33536cb11309fc00e3f477b705c7244401208b1fba9");
        assertThat(
                        json.readTree(saved.get(Layout.QUALITY))
                                .at("/claimBinding/templateSha256")
                                .asString())
                .isEqualTo("354e5773838e12be4a8506290ded39ea84dcc0f1c109ca72424e1568121bda89");
        assertThat(
                        json.readTree(saved.get(Layout.SCOPED))
                                .at("/claimBinding/templateSha256")
                                .asString())
                .isEqualTo("5fc10c8d35237ec8951d127f80049dc17323380e5393f7a3e85d22b2f74a97cd");
        var renamed = (ObjectNode) prefix.deepCopy();
        renamed.withObject("claimBinding").put("layout", Layout.RECOVERY.name());
        assertThatThrownBy(() -> model(Layout.RECOVERY).requireConfiguration(renamed.toString()))
                .isInstanceOf(RunFailureException.class)
                .hasMessage("MODEL_CONFIG_CHANGED");
        for (var layout : Layout.values()) {
            var restarted = model(layout);
            restarted.requireConfiguration(saved.get(layout));
            var config = json.readTree(saved.get(layout));
            assertThat(config.path("templateSha256")).isEqualTo(legacy.path("templateSha256"));
            if (layout != Layout.LEGACY)
                assertThat(config.at("/claimBinding/layout").asString()).isEqualTo(layout.name());
            for (var other : Layout.values()) {
                if (layout == other) continue;
                assertThat(config.at("/claimBinding/templateSha256"))
                        .isNotEqualTo(
                                json.readTree(saved.get(other)).at("/claimBinding/templateSha256"));
                assertThatThrownBy(() -> restarted.requireConfiguration(saved.get(other)))
                        .isInstanceOf(RunFailureException.class)
                        .hasMessage("MODEL_CONFIG_CHANGED");
            }
        }
    }
}
