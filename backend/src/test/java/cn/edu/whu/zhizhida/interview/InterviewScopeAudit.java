package cn.edu.whu.zhizhida.interview;

import cn.edu.whu.zhizhida.common.Sha256;
import cn.edu.whu.zhizhida.interview.api.InterviewSession.InterviewTurn;
import cn.edu.whu.zhizhida.interview.api.InterviewTraining;
import cn.edu.whu.zhizhida.interview.api.KnowledgeSnapshot;
import java.io.IOException;
import java.util.List;
import java.util.Set;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.node.ObjectNode;

/** 离线审计入口。输入只含合成问答和两节资料，不接收题号、预标或期望结果。 */
public final class InterviewScopeAudit {
    private static final JsonMapper JSON = JsonMapper.builder().build();

    private InterviewScopeAudit() {}

    public static void main(String[] args) throws IOException {
        boolean aliases = List.of(args).equals(List.of("--aliases"));
        if (!aliases && args.length > 0)
            throw new IllegalArgumentException("Unsupported scope probe");
        var samples = JSON.readTree(System.in.readAllBytes());
        if (!samples.isArray()) throw new IllegalArgumentException("Expected an array");
        var results = JSON.createArrayNode();
        for (var sample : samples) results.add(audit(sample, aliases));
        System.out.write(JSON.writeValueAsBytes(results));
        System.out.flush();
    }

    private static ObjectNode audit(JsonNode sample, boolean aliases) {
        boolean contextual = sample.has("question");
        if (aliases && !contextual) throw new IllegalArgumentException("Question required");
        if (!sample.propertyNames()
                .equals(
                        contextual
                                ? Set.of("answer", "material", "question")
                                : Set.of("answer", "material")))
            throw new IllegalArgumentException("Unexpected sample fields");
        String answer = sample.path("answer").asString();
        String text = sample.path("material").asString();
        var sections = text.split("(?m)(?=^# )");
        if (sections.length != 2) throw new IllegalArgumentException("Expected two sections");
        var first = excerpt("first", sections[0], 1);
        var second =
                excerpt(
                        "second",
                        sections[1],
                        1 + (int) sections[0].chars().filter(c -> c == '\n').count());
        var doc =
                new KnowledgeSnapshot(
                        "audit", "合成资料", "audit.md", 1, Sha256.hex(text), text, List.of(first));
        var docs = List.of(doc);
        var training = new InterviewTraining(InterviewTraining.Topic.PROJECT, null, null, docs);
        var turns =
                contextual
                        ? List.of(
                                new InterviewTurn(
                                        "interviewer", sample.path("question").asString()),
                                new InterviewTurn("user", answer))
                        : List.of(new InterviewTurn("user", answer));
        var raw =
                new InterviewClaimBinding(
                        turns,
                        InterviewAssessmentSources.references(1, training),
                        JSON.createObjectNode());
        var initial =
                aliases
                        ? raw.withAliases(docs)
                        : contextual ? raw.contextual(docs) : raw.scoped(docs);
        var receipt =
                new KnowledgeSnapshot.Reference(
                        doc.id(), doc.title(), doc.version(), doc.sha256(), List.of(second));
        var all =
                new InterviewClaimBinding(
                        turns,
                        InterviewAssessmentSources.references(1, training, List.of(receipt)),
                        initial.directory());
        var refreshed =
                aliases
                        ? all.withAliases(docs)
                        : contextual ? all.contextual(docs) : all.scoped(docs);
        check(initial.directory().equals(raw.directory()) && initial.directory().size() == 2);
        check(refreshed.directory().equals(all.directory()) && refreshed.directory().size() == 3);
        for (String id : List.of("E1", "E2"))
            check(initial.directory().path(id).equals(refreshed.directory().path(id)));
        check(
                accepted(raw, answer, "E2", first.content())
                        && accepted(all, answer, "E2", first.content())
                        && accepted(all, answer, "E3", second.content())
                        && !accepted(initial, answer, "E3", second.content()));
        var before = project(initial);
        var after = project(refreshed);
        check(
                before.path("answerScope")
                        .path("section")
                        .equals(after.path("answerScope").path("section")));
        String title = before.path("answerScope").path("section").asString("");
        check(
                title.isEmpty()
                        || answer.contains(title)
                        || sample.path("question").asString("").contains(title));
        boolean initialE2 = visible(before, "E2");
        boolean finalE2 = visible(after, "E2");
        boolean finalE3 = visible(after, "E3");
        int matched = title.isEmpty() ? 0 : finalE2 && !finalE3 ? 1 : !finalE2 && finalE3 ? 2 : -1;
        check(
                matched >= 0
                        && visible(before, "E1")
                        && visible(after, "E1")
                        && !visible(before, "E3"));
        if (matched == 0) check(initialE2 && finalE2 && finalE3);
        if (!contextual && matched != 0)
            check(title.equals(matched == 1 ? first.heading() : second.heading()));
        check(initialE2 == accepted(initial, answer, "E2", first.content()));
        check(finalE2 == accepted(refreshed, answer, "E2", first.content()));
        check(finalE3 == accepted(refreshed, answer, "E3", second.content()));
        var result =
                JSON.createObjectNode()
                        .put("matched", matched)
                        .put("initialE2", initialE2)
                        .put("refreshedE2", finalE2)
                        .put("refreshedE3", finalE3);
        if (contextual) result.put("cue", title);
        return result;
    }

    private static KnowledgeSnapshot.Excerpt excerpt(String id, String section, int start) {
        String text = section.strip();
        return new KnowledgeSnapshot.Excerpt(
                id,
                text.lines().findFirst().orElseThrow().substring(2).strip(),
                start,
                start + (int) text.lines().count() - 1,
                text);
    }

    private static ObjectNode project(InterviewClaimBinding binding) {
        var input = JSON.createObjectNode();
        input.putObject("untrustedEvidence").put("knowledgeReferences", "duplicate");
        binding.project(input);
        if (input.has("answerScope"))
            check(!input.path("untrustedEvidence").has("knowledgeReferences"));
        return input;
    }

    private static boolean visible(JsonNode projected, String id) {
        for (var item : projected.path("evidenceCatalog"))
            if (id.equals(item.path("evidenceId").asString())) return true;
        return false;
    }

    // 用完全相同的技术检查尝试绑定两侧原文。只验证来源资格，不判断这条主张的语义。
    private static boolean accepted(
            InterviewClaimBinding binding, String answer, String id, String quote) {
        var action = JSON.createObjectNode().put("action", "COMPLETE");
        var evidence =
                action.putArray("checks")
                        .addObject()
                        .put("dimension", "TECHNICAL_CORRECTNESS")
                        .put("status", "SUPPORTED")
                        .put("claim", "来源资格探针")
                        .putArray("evidence");
        evidence.addObject().put("evidenceId", "E1").put("quote", answer);
        evidence.addObject().put("evidenceId", id).put("quote", quote);
        try {
            return binding.prepare(action).claims().has("C1");
        } catch (InterviewReviewRejected rejected) {
            return false;
        }
    }

    private static void check(boolean valid) {
        if (!valid)
            throw new IllegalStateException("Evidence projection or binding invariant failed");
    }
}
