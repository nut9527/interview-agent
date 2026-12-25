package cn.edu.whu.zhizhida.interview;

import cn.edu.whu.zhizhida.common.Sha256;
import cn.edu.whu.zhizhida.common.execution.RunFailureException;
import cn.edu.whu.zhizhida.evaluation.api.AssessmentReference;
import cn.edu.whu.zhizhida.evaluation.api.AssessmentResult;
import cn.edu.whu.zhizhida.interview.InterviewCitationAnchors.Anchor;
import cn.edu.whu.zhizhida.interview.api.InterviewAgentState.Action;
import cn.edu.whu.zhizhida.interview.api.InterviewSession.InterviewTurn;
import cn.edu.whu.zhizhida.interview.api.KnowledgeSnapshot;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.JsonNodeFactory;
import tools.jackson.databind.node.ObjectNode;

/** 编号仅在一次回答内有效。恢复时从当前有权使用的快照重建正文，不能用检查点授予来源资格。 */
public final class InterviewClaimBinding {
    public static final String VERSION = "evidence-claims-v2";
    private static final Set<String> RESULT_FIELDS =
            Set.of("claimIds", "agentDecision", "feedback", "nextQuestion", "finalSummary");
    private final Map<String, Anchor> anchors = new LinkedHashMap<>();
    private final ObjectNode directory = JsonNodeFactory.instance.objectNode();
    private final int round;
    private final InterviewEvidenceScope scope;
    private final String question;

    public InterviewClaimBinding(
            List<InterviewTurn> turns, List<AssessmentReference> references, JsonNode previous) {
        scope = null;
        // 仅使用和 E1 直接相邻的本轮问题，不能让更早的追问替代当前语境。
        question =
                turns.size() >= 2
                                && "user".equals(turns.getLast().speaker())
                                && "interviewer".equals(turns.get(turns.size() - 2).speaker())
                        ? turns.get(turns.size() - 2).content()
                        : "";
        var answers =
                turns.stream()
                        .filter(t -> "user".equals(t.speaker()))
                        .map(InterviewTurn::content)
                        .toList();
        round = answers.size();
        for (var ref : references)
            if (ref.validity() != AssessmentResult.Validity.VALID
                    || ref.normalization() != AssessmentResult.Normalization.RAW_UTF16
                    || !Sha256.hex(ref.text()).equals(ref.sha256())) throw invalid();
        var available = new ArrayList<>(InterviewCitationAnchors.catalog(turns, references));
        if (round == 0 || available.isEmpty() || !"answer".equals(available.getFirst().sourceKey()))
            throw invalid();
        for (int i = 0; i < round - 1; i++) {
            String text = answers.get(i);
            InterviewCitationAnchors.add(
                    available,
                    "answer-" + (i + 1),
                    "HISTORICAL_ANSWER",
                    Sha256.hex(text),
                    text,
                    Math.max(1, text.length()));
        }
        // 检索回执可能重新排序。旧编号必须逐项复原，新锚点只能追加，撤销或换版时停止本轮。
        if (!previous.isObject()) throw invalid();
        for (int i = 1; i <= previous.size(); i++) {
            var saved = previous.path("E" + i);
            var anchor =
                    available.stream()
                            .filter(a -> a.anchorId().equals(saved.path("anchorId").asString()))
                            .findFirst()
                            .orElseThrow(InterviewClaimBinding::invalid);
            available.remove(anchor);
            if (!register(anchor).equals(saved)) throw invalid();
        }
        available.forEach(this::register);
        if (!"answer".equals(anchors.get("E1").sourceKey())) throw invalid();
    }

    private InterviewClaimBinding(InterviewClaimBinding original, InterviewEvidenceScope scope) {
        this.scope = scope;
        question = original.question;
        round = original.round;
        anchors.putAll(original.anchors);
        directory.setAll(original.directory);
    }

    InterviewClaimBinding scoped(List<KnowledgeSnapshot> snapshots) {
        var resolved = InterviewEvidenceScope.resolve(snapshots, anchors);
        return resolved == null && scope == null ? this : new InterviewClaimBinding(this, resolved);
    }

    InterviewClaimBinding contextual(List<KnowledgeSnapshot> snapshots) {
        return contextual(snapshots, false);
    }

    InterviewClaimBinding withAliases(List<KnowledgeSnapshot> snapshots) {
        return contextual(snapshots, true);
    }

    private InterviewClaimBinding contextual(List<KnowledgeSnapshot> snapshots, boolean aliases) {
        var resolved = InterviewEvidenceScope.resolve(snapshots, anchors, question, aliases);
        return resolved == null && scope == null ? this : new InterviewClaimBinding(this, resolved);
    }

    private ObjectNode register(Anchor anchor) {
        String id = "E" + (anchors.size() + 1);
        anchors.put(id, anchor);
        return directory
                .putObject(id)
                .put("anchorId", anchor.anchorId())
                .put("sourceKey", anchor.sourceKey())
                .put("sourceType", anchor.sourceType())
                .put("sourceVersion", anchor.sourceVersion())
                .put("sha256", anchor.sha256())
                .put("normalization", anchor.normalization())
                .put("offsetStart", anchor.offsetStart())
                .put("offsetEnd", anchor.offsetEnd());
    }

    public ObjectNode directory() {
        return directory.deepCopy();
    }

    void project(ObjectNode input) {
        if (scope != null) scope.project(input);
        var catalog = input.putArray("evidenceCatalog");
        anchors.forEach(
                (id, anchor) -> {
                    if (scope != null && scope.excluded().contains(id)) return;
                    var item =
                            catalog.addObject()
                                    .put("evidenceId", id)
                                    .put("type", anchor.sourceType());
                    if ("answer".equals(anchor.sourceKey())) item.put("answerRound", round);
                    else if ("HISTORICAL_ANSWER".equals(anchor.sourceType()))
                        item.put(
                                "answerRound",
                                Integer.parseInt(anchor.sourceKey().substring("answer-".length())));
                    else item.put("content", anchor.content());
                });
    }

    /** 仅构造候选。调用方还须完成通用检查、目标校验，只有 COMPLETE 可以写入可选主张。 */
    public record Proposal(JsonNode action, ObjectNode claims, ObjectNode boundary) {}

    public Proposal prepare(JsonNode input) {
        var action = input.deepCopy();
        boolean complete = "COMPLETE".equals(action.path("action").asString());
        var claims = JsonNodeFactory.instance.objectNode();
        ObjectNode boundary = null;
        require(action.path("checks").isArray() && action.path("checks").size() <= 6);
        for (var node : action.path("checks")) {
            require(
                    node.isObject()
                            && node.path("evidence").isArray()
                            && node.path("evidence").size() <= 3);
            var check = (ObjectNode) node;
            if (complete && !check.has("nextAction")) check.put("nextAction", "");
            require(check.path("nextAction").isString());
            String status = check.path("status").asString();
            boolean contradicted = "CONTRADICTED".equals(status);
            boolean technical = "TECHNICAL_CORRECTNESS".equals(check.path("dimension").asString());
            boolean observed = contradicted || "SUPPORTED".equals(status);
            var item = JsonNodeFactory.instance.objectNode();
            var citations = item.putArray("citations");
            boolean answer = false, reference = false;
            var seen = new HashSet<String>();
            for (var evidence : check.path("evidence")) {
                require(
                        evidence.isObject()
                                && evidence.propertyNames().equals(Set.of("evidenceId", "quote"))
                                && evidence.path("evidenceId").isString()
                                && evidence.path("quote").isString());
                String id = evidence.path("evidenceId").asString();
                require(scope == null || !scope.excluded().contains(id));
                var anchor = anchors.get(id);
                require(anchor != null);
                boolean latest = "answer".equals(anchor.sourceKey());
                boolean historical = "HISTORICAL_ANSWER".equals(anchor.sourceType());
                require(!historical || !observed);
                String quote = evidence.path("quote").asString();
                require(seen.add(anchor.anchorId() + ":" + quote));
                var citation =
                        citations
                                .addObject()
                                .put("sourceKey", anchor.sourceKey())
                                .put("anchorId", anchor.anchorId())
                                .put("quote", quote)
                                .put(
                                        "relation",
                                        latest
                                                ? "SELF_REPORT"
                                                : contradicted ? "COUNTEREVIDENCE" : "SUPPORT");
                // 在 ACTION 阶段即拒绝含糊或越界的引文；FINAL 仍用原锚点重验版本和偏移。
                try {
                    InterviewCitationAnchors.locate(
                            citation.deepCopy(), anchor.sourceKey(), List.of(anchor));
                } catch (InterviewReviewRejected rejected) {
                    throw InterviewReviewRejected.boundEvidence();
                }
                answer |= latest;
                reference |= !latest && !historical;
                var normalized = (ObjectNode) evidence;
                normalized.remove("evidenceId");
                normalized.put("sourceId", latest ? "answer-" + round : anchor.sourceKey());
            }
            if (check.has("boundary")) {
                if (!complete || !technical || !observed || contradicted || !answer || !reference)
                    throw InterviewReviewRejected.invalidBoundary();
                // 验证范围仅用于追问，不能成为额外的评分主张或改变通用检查格式。
                boundary = verifiedBoundary(check.remove("boundary"));
            }
            if (!observed) continue;
            // 模型可能单列一项「资料这样写」。仅记录已核对的资料，绝不签发候选人评价编号。
            if (technical && !contradicted && reference && !answer) continue;
            require(answer && (!technical || reference) && (!contradicted || technical));
            if (!complete) continue;
            String limitation = check.path("nextAction").asString();
            item.put("dimension", check.path("dimension").asString())
                    .put("status", "OBSERVED")
                    .put("claimText", check.path("claim").asString())
                    .put("claimStatus", status)
                    .put("limitation", limitation.isBlank() ? "仅核对引文与来源，语义仍待复核" : limitation)
                    .put("majorCorrection", contradicted);
            claims.set("C" + (claims.size() + 1), item);
        }
        return new Proposal(action, claims, boundary);
    }

    private ObjectNode verifiedBoundary(JsonNode candidate) {
        if (!candidate.isObject()
                || !candidate.propertyNames().equals(Set.of("axis", "verified"))
                || !candidate.path("axis").isString()
                || !candidate.path("verified").isString()
                || !InterviewDecisionContract.BOUNDARY_TASKS.containsKey(
                        candidate.path("axis").asString()))
            throw InterviewReviewRejected.invalidBoundary();
        var latest = anchors.get("E1");
        var citation =
                JsonNodeFactory.instance
                        .objectNode()
                        .put("anchorId", latest.anchorId())
                        .put("quote", candidate.path("verified").asString());
        try {
            InterviewCitationAnchors.locate(citation, latest.sourceKey(), List.of(latest));
        } catch (InterviewReviewRejected rejected) {
            throw InterviewReviewRejected.invalidBoundary();
        }
        return (ObjectNode) candidate;
    }

    /** 只把已核对的技术规则送入追问。技术背景可以没有个人评价，未决计划不能当规则。 */
    static JsonNode checkedRules(JsonNode history) {
        var rules = JsonNodeFactory.instance.arrayNode();
        if (history.isEmpty()) return rules;
        var last = history.get(history.size() - 1);
        if (!"COMPLETE".equals(last.path("action").asString())) return rules;
        for (var check : last.path("checks")) {
            if (!"TECHNICAL_CORRECTNESS".equals(check.path("dimension").asString())
                    || "INSUFFICIENT".equals(check.path("status").asString())) continue;
            for (var evidence : check.path("evidence"))
                if (evidence.path("sourceId").asString().startsWith("knowledge/"))
                    rules.add(evidence.path("quote").asString());
        }
        return rules;
    }

    /** 技术检查每轮至多一条。用已签发的编号关联回答和规则，不转发模型自由撰写的取证计划。 */
    static ObjectNode followUpTarget(JsonNode claims, JsonNode rules, JsonNode boundary) {
        var target = JsonNodeFactory.instance.objectNode();
        if (rules.isEmpty()) return target.put("mode", "FIND_FACT");
        // ACTION 的第一条适用资料引文是决定条件。只取核验后的双侧原文，不采用 claim 或 nextAction 的概括。
        target.set("condition", rules.get(0));
        for (String id : claims.propertyNames()) {
            var claim = claims.path(id);
            if (!"TECHNICAL_CORRECTNESS".equals(claim.path("dimension").asString())) continue;
            boolean disputed = "CONTRADICTED".equals(claim.path("claimStatus").asString());
            for (var citation : claim.path("citations")) {
                if (!"SELF_REPORT".equals(citation.path("relation").asString())) continue;
                target.set("answerAtIssue", citation.path("quote"));
                break;
            }
            if (!disputed && boundary != null) {
                target.set("verified", boundary.path("verified"));
                target.set("axis", boundary.path("axis"));
            }
            return target.put("mode", disputed ? "RECONCILE" : "TEST_BOUNDARY").put("claimId", id);
        }
        // 只有资料、没有对应自述时，不推断候选人实际遵守了规则。
        return target.put("mode", "ASK_PRACTICE");
    }

    /** 这里只验证问句形式。多项要求能否用一个事实回答仍需要独立评审。 */
    public static void validateQuestion(String question) {
        String text = question.strip();
        if (!(text.endsWith("？") || text.endsWith("?"))
                || text.chars().filter(c -> c == '？' || c == '?').count() != 1)
            throw InterviewReviewRejected.singleQuestion();
    }

    static JsonNode describe(JsonNode claims, boolean scoped) {
        var list = JsonNodeFactory.instance.arrayNode();
        for (String key : claims.propertyNames()) {
            var item = claims.path(key);
            var row =
                    list.addObject()
                            .put("claimId", key)
                            .put("dimension", item.path("dimension").asString())
                            .put("status", item.path("claimStatus").asString());
            if (scoped) {
                // 模型概括可能夹带未入选的资料。自述和独立规则分别传递。
                var quotes = row.putArray("answerQuotes");
                for (var citation : item.path("citations"))
                    if ("SELF_REPORT".equals(citation.path("relation").asString()))
                        quotes.add(citation.path("quote"));
            } else row.put("claim", item.path("claimText").asString());
        }
        return list;
    }

    public static void expand(JsonNode result, JsonNode claims) {
        var ids = result.path("claimIds");
        if (!result.isObject()
                || !RESULT_FIELDS.containsAll(result.propertyNames())
                || !ids.isArray()
                || ids.size() > 6) throw InterviewReviewRejected.boundClaims();
        var selected = new HashSet<String>();
        var items = JsonNodeFactory.instance.arrayNode();
        for (var id : ids) {
            if (!id.isString()
                    || !claims.path(id.asString()).isObject()
                    || !selected.add(id.asString())) throw InterviewReviewRejected.boundClaims();
            items.add(claims.path(id.asString()).deepCopy());
        }
        var body = (ObjectNode) result;
        body.remove("claimIds");
        body.putObject("assessment")
                .putObject("detail")
                .put("protocolVersion", InterviewOutputContract.SPARSE_ASSESSMENT_VERSION)
                .set("items", items);
    }

    /** 仅在动作唯一时补动作。模型已选择合法追问时，目标只能是当前能力，不改写任何显式值。 */
    public static void completeForcedFollowUp(JsonNode result, String context) {
        var agent = InterviewAgentContext.decode(context);
        if (agent == null
                || agent.routing() == null
                || !agent.routing().allowedActions().contains(Action.FOLLOW_UP)
                || !(result.path("agentDecision") instanceof ObjectNode decision)) return;
        if (!decision.has("action") && agent.routing().allowedActions().size() == 1)
            decision.put("action", Action.FOLLOW_UP.name());
        if (Action.FOLLOW_UP.name().equals(decision.path("action").asString())
                && !decision.has("nextCompetencyId"))
            decision.put("nextCompetencyId", agent.routing().current().id());
    }

    private static void require(boolean valid) {
        if (!valid) throw InterviewReviewRejected.boundEvidence();
    }

    private static RunFailureException invalid() {
        return new RunFailureException("RUN_CHECKPOINT_INVALID");
    }
}
