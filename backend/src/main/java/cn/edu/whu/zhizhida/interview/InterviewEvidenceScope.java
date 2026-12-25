package cn.edu.whu.zhizhida.interview;

import cn.edu.whu.zhizhida.common.Sha256;
import cn.edu.whu.zhizhida.interview.InterviewCitationAnchors.Anchor;
import cn.edu.whu.zhizhida.interview.api.KnowledgeSnapshot;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.regex.Pattern;
import tools.jackson.databind.node.ObjectNode;

/** 只识别回答明确点名的单篇、同级章节。标题用于限缩已有证据，不能授予正文访问权。 */
record InterviewEvidenceScope(String section, List<String> matches, Set<String> excluded) {
    private static final Pattern HEADING = Pattern.compile("^(#{1,6})[ \\t]+(.+)$");
    private static final Pattern FENCE = Pattern.compile("^ {0,3}(`{3,}|~{3,})(.*)$");
    private static final Pattern SHORT_NAME = Pattern.compile("[\\p{IsHan}]{3,24}");
    private static final Pattern INTRO =
            Pattern.compile("(?:我(?:们)?(?:负责|接|做)?的?)?(?:在|对|对于|如果是)?");

    private record Heading(int start, String title) {}

    static InterviewEvidenceScope resolve(
            List<KnowledgeSnapshot> docs, Map<String, Anchor> anchors) {
        return resolve(docs, anchors, null, false);
    }

    // null 严格复用原布局；新布局即使没有相邻问题也可以检查回答本身。
    static InterviewEvidenceScope resolve(
            List<KnowledgeSnapshot> docs,
            Map<String, Anchor> anchors,
            String question,
            boolean aliases) {
        if (docs == null || docs.size() != 1) return null;
        var doc = docs.getFirst();
        String text = doc.content();
        if (text == null || !Sha256.hex(text).equals(doc.sha256())) return null;
        String answer = anchors.get("E1").content().stripLeading();
        var headings = headings(text);
        if (headings.size() < 2) return null;
        if (headings.stream().anyMatch(h -> !SHORT_NAME.matcher(h.title()).matches())) return null;
        Heading target = null;
        String cue;
        if (question != null) {
            var titles = headings.stream().map(Heading::title).toList();
            var match =
                    aliases
                            ? InterviewBranchAliases.match(titles, answer, question)
                            : InterviewBranchMatcher.match(titles, answer, question);
            if (match == null) return null;
            target = headings.get(match.index());
            cue = match.cue();
        } else {
            for (var h : headings) {
                int pos = answer.indexOf(h.title());
                if (pos < 0) continue;
                if (target != null || !INTRO.matcher(answer.substring(0, pos)).matches())
                    return null;
                target = h;
            }
            if (target == null) return null;
            cue = target.title();
        }
        String prefix = "knowledge/" + doc.id() + "/";
        var matching = new ArrayList<String>();
        var excluded = new HashSet<String>();
        for (var entry : anchors.entrySet()) {
            var a = entry.getValue();
            if (!"KNOWLEDGE_EXCERPT".equals(a.sourceType())) continue;
            if (!a.sourceKey().startsWith(prefix)
                    || !a.sourceVersion().equals(doc.version() + "@" + doc.sha256())) return null;
            // 旧摘录与长段切片可能不带标题。必须能在原版本中唯一定位，且不得跨越章节。
            int start = text.indexOf(a.content());
            if (start < 0 || text.indexOf(a.content(), start + 1) >= 0) return null;
            Heading owner = null;
            for (var h : headings) {
                if (h.start() >= start + a.content().length()) break;
                if (h.start() > start) return null;
                owner = h;
            }
            if (owner == null) return null;
            if (owner.equals(target)) matching.add(entry.getKey());
            else excluded.add(entry.getKey());
        }
        return new InterviewEvidenceScope(cue, List.copyOf(matching), Set.copyOf(excluded));
    }

    private static List<Heading> headings(String text) {
        var headings = new ArrayList<Heading>();
        int level = 0;
        String fence = "";
        for (int start = 0; start < text.length(); ) {
            int next = text.indexOf('\n', start);
            String line = text.substring(start, next < 0 ? text.length() : next).stripTrailing();
            var marker = FENCE.matcher(line);
            if (marker.matches()) {
                String token = marker.group(1);
                if (fence.isEmpty()) fence = token;
                else if (token.startsWith(fence) && marker.group(2).isBlank()) fence = "";
            } else if (fence.isEmpty()) {
                var heading = HEADING.matcher(line);
                if (heading.matches()) {
                    if (level != 0 && level != heading.group(1).length()) return List.of();
                    level = heading.group(1).length();
                    headings.add(new Heading(start, heading.group(2).strip()));
                }
            }
            if (next < 0) break;
            start = next + 1;
        }
        return fence.isEmpty() ? headings : List.of();
    }

    void project(ObjectNode input) {
        // 删除未经过本次过滤的重复知识视图，保留 E 编号及服务端完整目录。
        if (input.path("untrustedEvidence") instanceof ObjectNode evidence)
            evidence.remove("knowledgeReferences");
        var ids =
                input.putObject("answerScope")
                        .put("section", section)
                        .putArray("matchingExcerptIds");
        matches.forEach(ids::add);
    }
}
