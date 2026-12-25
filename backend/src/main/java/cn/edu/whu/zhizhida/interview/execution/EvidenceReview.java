package cn.edu.whu.zhizhida.interview.execution;

import cn.edu.whu.zhizhida.evaluation.api.DetailedAssessment.Dimension;
import cn.edu.whu.zhizhida.interview.InterviewAssessmentSources;
import cn.edu.whu.zhizhida.interview.InterviewReviewRejected;
import cn.edu.whu.zhizhida.interview.api.InterviewTraining;
import cn.edu.whu.zhizhida.interview.api.KnowledgeSnapshot;
import java.util.ArrayList;
import java.util.EnumMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ObjectNode;

/** 模型判断支持关系，服务端核对来源并约束最终结论不能跳过未解决的检查。 */
final class EvidenceReview {
    private EvidenceReview() {}

    record Source(String text, boolean reference) {}

    static Map<String, Source> references(
            long owner, InterviewTraining training, List<KnowledgeSnapshot.Reference> retrieved) {
        var sources = new LinkedHashMap<String, Source>();
        for (var reference : InterviewAssessmentSources.references(owner, training, retrieved))
            sources.put(reference.key(), new Source(reference.text(), true));
        return sources;
    }

    /** 引文已绑定到当前回答及独立来源。只核对差异短语的出处，语义是否互斥仍由模型判断。 */
    static void verifyContrasts(JsonNode action) {
        if (!"COMPLETE".equals(action.path("action").asString())) return;
        for (var check : action.path("checks")) {
            if (!"CONTRADICTED".equals(check.path("status").asString())) continue;
            var contrast = check.path("contrast");
            if (!contrast.isObject() || !contrast.propertyNames().equals(Set.of("answer", "rule")))
                throw InterviewReviewRejected.invalidContrast();
            String answer = contrastText(contrast.path("answer"));
            String rule = contrastText(contrast.path("rule"));
            String self = null, source = null;
            for (var item : check.path("evidence")) {
                if (item.path("sourceId").asString().startsWith("answer-")) {
                    if (self == null) self = item.path("quote").asString();
                } else if (source == null) source = item.path("quote").asString();
            }
            if (self == null
                    || source == null
                    || !self.contains(answer)
                    || !source.contains(rule)
                    || normalize(answer).equals(normalize(rule))
                    || (self.contains(rule) && source.contains(answer)))
                throw InterviewReviewRejected.invalidContrast();
            // 保留有上下文的完整引文，短语不增加评价主张或传给 FINAL。
            ((ObjectNode) check).remove("contrast");
        }
    }

    private static String contrastText(JsonNode value) {
        if (!value.isString() || value.asString().isBlank() || value.asString().length() > 80)
            throw InterviewReviewRejected.invalidContrast();
        return value.asString().strip();
    }

    private static String normalize(String phrase) {
        return phrase.replaceAll("[\\s\\p{Z}]+", "");
    }

    static void validate(JsonNode action, Map<String, Source> sources, boolean opening) {
        var checks = action.path("checks");
        if (opening && checks.isMissingNode()) return;
        require(
                checks.isArray() && checks.size() <= 6 && (opening || !checks.isEmpty()),
                "checks 需要1至6项证据检查，开场可为空");
        var dimensions = new EnumMap<Dimension, Integer>(Dimension.class);
        for (int index = 0; index < checks.size(); index++) {
            var check = checks.get(index);
            require(
                    check.isObject()
                            && check.propertyNames()
                                    .equals(
                                            Set.of(
                                                    "dimension",
                                                    "claim",
                                                    "status",
                                                    "evidence",
                                                    "nextAction")),
                    "证据检查字段不完整");
            var dimension =
                    java.util.Arrays.stream(Dimension.values())
                            .filter(d -> d.name().equals(check.path("dimension").asString()))
                            .findFirst()
                            .orElseThrow(() -> new InterviewReviewRejected("证据检查维度无效"));
            Integer first = dimensions.putIfAbsent(dimension, index);
            if (first != null)
                throw InterviewReviewRejected.duplicateDimension(dimension, first, index);
            text(check, "claim", 240, false);
            text(check, "nextAction", 240, true);
            String status = check.path("status").asString();
            require(
                    Set.of("SUPPORTED", "CONTRADICTED", "INSUFFICIENT").contains(status),
                    "证据检查状态无效");
            var evidence = check.path("evidence");
            require(
                    evidence.isArray()
                            && evidence.size() <= 3
                            && (status.equals("INSUFFICIENT") || !evidence.isEmpty()),
                    "判断支持或矛盾必须附原文证据");
            for (var ref : evidence) {
                require(
                        ref.isObject() && ref.propertyNames().equals(Set.of("sourceId", "quote")),
                        "引文必须包含sourceId和quote");
                text(ref, "sourceId", 240, false);
                String quote = text(ref, "quote", 500, false);
                var source = sources.get(ref.path("sourceId").asString());
                if (source == null || !source.text().contains(quote))
                    throw InterviewReviewRejected.actionEvidenceSource();
            }
        }
        if (action.path("action").asString().equals("REVISE"))
            require(
                    !checks.isEmpty()
                            && java.util.stream.StreamSupport.stream(checks.spliterator(), false)
                                    .anyMatch(
                                            c ->
                                                    !c.path("status").asString().equals("SUPPORTED")
                                                            && !c.path("nextAction")
                                                                    .asString()
                                                                    .isBlank()),
                    "REVISE 必须指出未解决主张和下一步取证目标");
    }

    static JsonNode compactUnresolved(JsonNode action) {
        var checks = action.path("checks");
        if (!"COMPLETE".equals(action.path("action").asString())
                || !checks.isArray()
                || checks.size() > 6) return action;
        var repeated = new LinkedHashMap<String, List<JsonNode>>();
        for (var check : checks)
            repeated.computeIfAbsent(
                            check.path("dimension").asString(), ignored -> new ArrayList<>())
                    .add(check);
        if (repeated.values().stream().noneMatch(items -> items.size() > 1)) return action;
        // Only duplicate unknown observations can be reduced. Validate each entry before reducing
        // it.
        var copy = (ObjectNode) action.deepCopy();
        var reduced = copy.putArray("checks");
        for (var items : repeated.values()) {
            if (items.size() > 1 && items.stream().allMatch(EvidenceReview::emptyUnresolved))
                reduced.add(items.getFirst());
            else items.forEach(reduced::add);
        }
        return copy;
    }

    private static boolean emptyUnresolved(JsonNode check) {
        return check.propertyNames()
                        .equals(Set.of("dimension", "claim", "status", "evidence", "nextAction"))
                && "INSUFFICIENT".equals(check.path("status").asString())
                && check.path("evidence").isArray()
                && check.path("evidence").isEmpty()
                && check.path("claim").isString()
                && !check.path("claim").asString().isBlank()
                && check.path("claim").asString().length() <= 240
                && check.path("nextAction").isString()
                && check.path("nextAction").asString().length() <= 240;
    }

    static boolean apply(ObjectNode checkpoint, JsonNode action) {
        boolean revise = action.path("action").asString().equals("REVISE");
        if (revise) {
            require(!checkpoint.path("actionRepaired").asBoolean(), "修正后须提交 COMPLETE");
            require(!checkpoint.path("evidenceRevised").asBoolean(), "证据检查最多修订一次，请完成检查并保留未知");
        }
        var checks = action.path("checks");
        checkpoint.set(
                "evidenceReview", checks.isArray() ? checks.deepCopy() : checkpoint.arrayNode());
        checkpoint.withArray("evidenceHistory").add(action);
        if (!revise) return false;
        checkpoint.put("evidenceRevised", true);
        return true;
    }

    static void validateFinal(JsonNode payload, JsonNode checks, Map<String, Source> sources) {
        if (!checks.isArray())
            checks = tools.jackson.databind.node.JsonNodeFactory.instance.arrayNode();
        var assessment = payload.path("assessment");
        validateItems(assessment.path("items"), checks, sources);
        validateItems(assessment.path("detail").path("items"), checks, sources);
    }

    private static void validateItems(
            JsonNode items, JsonNode checks, Map<String, Source> sources) {
        for (var item : items) {
            var matching =
                    java.util.stream.StreamSupport.stream(checks.spliterator(), false)
                            .filter(c -> c.path("dimension").equals(item.path("dimension")))
                            .findFirst();
            String conclusion = item.path("claimStatus").asString();
            if (Set.of("SUPPORTED", "CONTRADICTED").contains(conclusion) && matching.isEmpty()) {
                for (var dimension : Dimension.values())
                    if (dimension.name().equals(item.path("dimension").asString()))
                        throw InterviewReviewRejected.unresolvedAssessment(dimension);
                require(false, "确定结论必须有同维度的证据检查；未检查维度保留未知或争议");
            }
            if (matching.isPresent()) {
                String checked = matching.get().path("status").asString();
                if (checked.equals("INSUFFICIENT")
                        && Set.of("SUPPORTED", "CONTRADICTED").contains(conclusion)) {
                    for (var dimension : Dimension.values())
                        if (dimension.name().equals(item.path("dimension").asString()))
                            throw InterviewReviewRejected.unresolvedAssessment(dimension);
                }
                require(
                        conclusion.equals(checked)
                                || Set.of("INSUFFICIENT", "DISPUTED").contains(conclusion),
                        "最终评价不能推翻已核对的证据状态或将待核对维度改为确定结论");
            }
            if (item.path("majorCorrection").asBoolean()) {
                require(
                        matching.isPresent()
                                && matching.get().path("status").asString().equals("CONTRADICTED"),
                        "重大纠错必须先完成反证检查");
                require(
                        java.util.stream.StreamSupport.stream(
                                        matching.get().path("evidence").spliterator(), false)
                                .anyMatch(
                                        e -> {
                                            var source = sources.get(e.path("sourceId").asString());
                                            return source != null
                                                    && source.reference()
                                                    && source.text()
                                                            .contains(e.path("quote").asString());
                                        }),
                        "重大纠错需要已提供参考资料的反证，回答自述不足以证明技术错误");
            }
        }
    }

    private static String text(JsonNode node, String key, int max, boolean empty) {
        var value = node.path(key);
        require(
                value.isString()
                        && value.asString().length() <= max
                        && (empty || !value.asString().isBlank()),
                "证据检查字段无效：" + key);
        return value.asString();
    }

    private static void require(boolean valid, String message) {
        if (!valid) throw new InterviewReviewRejected(message);
    }
}
