package cn.edu.whu.zhizhida.knowledge;

import cn.edu.whu.zhizhida.knowledge.domain.KnowledgeText;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.regex.Pattern;

/** 候选顺序不变。先取命中查询词的原句，再沿相邻句扩展；所有坐标相对于原始块。 */
final class EvidenceWindow {
    private static final Pattern STOP = Pattern.compile("[。！？；\\n]|(?<=[.!?])\\s");

    record Slice(int index, int start, int end) {}

    record Packed(List<Slice> slices, int tokens) {}

    private record Span(int start, int end, int cost, double score) {}

    static Packed pack(String query, List<String> ranked, int budget) {
        if (budget < 0) throw new IllegalArgumentException("Negative budget");
        var terms = KnowledgeText.tokens(query);
        var slices = new ArrayList<Slice>();
        var bodies = new ArrayList<String>();
        // 各块的软上限随总预算提高。未用完的余额留给后面的候选。
        int cap = Math.min(256, 96 + budget / 28);
        int left = budget;
        for (int i = 0; i < ranked.size() && left > 0; i++) {
            String body = ranked.get(i);
            if (body.isBlank()) continue;
            int limit = Math.min(left, cap);
            if (limit < 24 && !slices.isEmpty()) break;
            Span s = choose(body, terms, limit);
            if (s == null) continue;
            slices.add(new Slice(i, s.start, s.end));
            bodies.add(body.substring(s.start, s.end));
            left -= s.cost + 1;
        }
        // 分段独立计数未必等于拼接后重新编码。逐块回退，绝不交付超预算窗口。
        int actual = TokenBudgetContext.count(bodies);
        while (actual > budget) {
            bodies.removeLast();
            slices.removeLast();
            actual = TokenBudgetContext.count(bodies);
        }
        return new Packed(List.copyOf(slices), actual);
    }

    private static Span choose(String body, List<String> terms, int limit) {
        int whole = TokenBudgetContext.count(List.of(body));
        if (whole <= limit) return new Span(0, body.length(), whole, 0);
        var spans = new ArrayList<Span>();
        var stops = STOP.matcher(body);
        int start = 0;
        while (start < body.length()) {
            int end = stops.find() ? stops.end() : body.length();
            split(body, start, end, terms, limit, spans);
            start = end;
        }
        int best = -1;
        for (int i = 0; i < spans.size(); i++) {
            if (best < 0 || spans.get(i).score > spans.get(best).score) best = i;
        }
        if (best < 0) return null;
        Span anchor = spans.get(best);
        int lo = best, hi = best;
        boolean before = true, after = true;
        int cost = anchor.cost;
        while (true) {
            before &= lo > 0;
            after &= hi + 1 < spans.size();
            if (!before && !after) break;
            // 命中相同时优先保留其后的解释或列表项。
            boolean right =
                    !before || (after && spans.get(hi + 1).score >= spans.get(lo - 1).score);
            int a = right ? lo : lo - 1;
            int b = right ? hi + 1 : hi;
            String text = body.substring(spans.get(a).start, spans.get(b).end);
            int total = TokenBudgetContext.count(List.of(text));
            if (total > limit) {
                if (right) after = false;
                else before = false;
            } else {
                lo = a;
                hi = b;
                cost = total;
            }
        }
        return new Span(spans.get(lo).start, spans.get(hi).end, cost, anchor.score);
    }

    // 无标点长行也必须可以选中后半段。按 Unicode 码点二分，避免截断代理对。
    private static void split(
            String body, int a, int b, List<String> terms, int limit, List<Span> spans) {
        String raw = body.substring(a, b);
        if (raw.isBlank()) return;
        int cost = TokenBudgetContext.count(List.of(raw));
        if (cost > limit) {
            int size = raw.codePointCount(0, raw.length());
            if (size == 1) return;
            int mid = body.offsetByCodePoints(a, size / 2);
            split(body, a, mid, terms, limit, spans);
            split(body, mid, b, terms, limit, spans);
            return;
        }
        String lower = raw.toLowerCase(Locale.ROOT);
        double score = 0;
        for (var term : terms) if (lower.contains(term)) score += Math.min(4, term.length());
        spans.add(new Span(a, b, cost, score / Math.sqrt(32 + cost)));
    }

    private EvidenceWindow() {}
}
