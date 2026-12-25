package cn.edu.whu.zhizhida.knowledge;

import cn.edu.whu.zhizhida.knowledge.domain.KnowledgeText;
import java.util.*;
import java.util.regex.Pattern;

/** 在已有排名内保留连续的原文段落。被跳过的内容两侧始终是两个独立证据段。 */
final class ParagraphWindow {
    private static final Pattern CODE =
            Pattern.compile(
                    "(?im)^ {0,3}(`{3,}|~{3,})[^\\n]*\\n[\\s\\S]*?^ {0,3}\\1[ \\t]*(?:\\n|$)");
    private static final Pattern BREAK = Pattern.compile("\\n[ \\t]*\\n+");
    private static final Pattern NEED_CODE =
            Pattern.compile("代码|编写|SQL\\s*语句|命令行|示例代码|伪代码|源码", Pattern.CASE_INSENSITIVE);

    private record Piece(int start, int end, double priority, int tokens) {}

    private static List<Piece> passages(String text, List<String> terms, int cap, boolean code) {
        var candidates = new ArrayList<Piece>();
        var fences = CODE.matcher(text);
        int cursor = 0;
        while (cursor < text.length()) {
            boolean skip = !code && fences.find();
            int stop = skip ? fences.start() : text.length();
            var breaks = BREAK.matcher(text).region(cursor, stop);
            while (cursor < stop) {
                boolean cut = breaks.find();
                int end = cut ? breaks.start() : stop;
                var raw = text.substring(cursor, end);
                if (!raw.isBlank()) {
                    String lower = raw.toLowerCase(Locale.ROOT);
                    double relevance = 0;
                    for (var term : terms)
                        if (lower.contains(term)) relevance += Math.min(term.length(), 4);
                    int tokens = TokenBudgetContext.count(List.of(raw));
                    candidates.add(
                            new Piece(cursor, end, relevance / Math.sqrt(tokens + 64), tokens));
                }
                cursor = cut ? breaks.end() : stop;
            }
            if (skip) cursor = fences.end();
        }
        // 代码问题与只含代码的块保留原文。普通段落按覆盖查询词优先，允许完整首选段超过软上限。
        if (code || candidates.isEmpty()) return List.of(new Piece(0, text.length(), 0, 0));
        candidates.sort(Comparator.comparingDouble(Piece::priority).reversed());
        var kept = new ArrayList<Piece>();
        for (var piece : candidates) {
            if (piece.tokens <= cap || kept.isEmpty()) {
                kept.add(piece);
                cap -= piece.tokens + 1;
            }
        }
        kept.sort(Comparator.comparingInt(Piece::start));
        return kept;
    }

    static EvidenceWindow.Packed pack(String query, List<String> ranked, int budget) {
        return pack(query, ranked, budget, false);
    }

    static EvidenceWindow.Packed pack(
            String query, List<String> ranked, int budget, boolean preserveProse) {
        if (budget < 0) throw new IllegalArgumentException("Negative budget");
        if (budget == 0) return new EvidenceWindow.Packed(List.of(), 0);
        var terms = KnowledgeText.tokens(query);
        boolean code = NEED_CODE.matcher(query).find();
        var refs = new ArrayList<EvidenceWindow.Slice>();
        var bodies = new ArrayList<String>();
        int spent = 0;
        for (int i = 0; i < ranked.size() && spent < budget + 32; i++) {
            String text = ranked.get(i);
            if (text.isBlank()) continue;
            // 小预算留出后续候选位置，宽预算保留更多相邻段落，不对排位靠前的块强制切句。
            // 结构对照只移除成对代码围栏，不裁剪解释段落，单独测出段落打分的影响。
            var pieces =
                    preserveProse
                            ? prose(text, code)
                            : passages(text, terms, 128 + budget / 12, code);
            for (var p : pieces) {
                String body = text.substring(p.start, p.end);
                refs.add(new EvidenceWindow.Slice(i, p.start, p.end));
                bodies.add(body);
                spent += (p.tokens > 0 ? p.tokens : TokenBudgetContext.count(List.of(body))) + 1;
            }
        }
        var packed = TokenBudgetContext.pack(bodies, budget).getFirst();
        var slices = new ArrayList<EvidenceWindow.Slice>();
        for (int i = 0; i < packed.parts().size(); i++) {
            var r = refs.get(i);
            slices.add(
                    new EvidenceWindow.Slice(
                            r.index(), r.start(), r.start() + packed.parts().get(i).length()));
        }
        return new EvidenceWindow.Packed(List.copyOf(slices), packed.tokens());
    }

    private static List<Piece> prose(String text, boolean code) {
        var spans = new ArrayList<Piece>();
        var matcher = CODE.matcher(text);
        int start = 0;
        while (!code && matcher.find()) {
            if (!text.substring(start, matcher.start()).isBlank())
                spans.add(new Piece(start, matcher.start(), 0, 0));
            start = matcher.end();
        }
        if (!text.substring(start).isBlank()) spans.add(new Piece(start, text.length(), 0, 0));
        if (spans.isEmpty()) return List.of(new Piece(0, text.length(), 0, 0));
        return spans;
    }

    private ParagraphWindow() {}
}
