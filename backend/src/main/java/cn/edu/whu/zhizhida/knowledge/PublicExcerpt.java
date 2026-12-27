package cn.edu.whu.zhizhida.knowledge;

import cn.edu.whu.zhizhida.knowledge.api.KnowledgeDocument.Hit;
import cn.edu.whu.zhizhida.knowledge.domain.KnowledgeText;
import java.text.Normalizer;
import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.regex.Pattern;

/** 只使用单个公共来源的已召回片段，不沿链接或偏移补读相邻内容。 */
final class PublicExcerpt {
    private static final int LIMIT = 360;
    private static final int READING_LIMIT = 600;
    static final String BREAK = "\n〔节选间隔〕\n";
    private static final Pattern CLAUSE = Pattern.compile("[，。；？！,;?!]+");
    private static final Pattern CONDITION = Pattern.compile("如果|否则|若|不|没|无|未|除非|失败|仅当");
    private static final Pattern NAVIGATION =
            Pattern.compile(
                    "(?i)#{1,6}\\s+.*|(?:[-*+]|\\d+[.)])?\\s*!?\\[[^]]*]\\(.*\\)|<img\\b.*>|"
                            + "(?:目录|contents|table of contents|\\[toc])[:：]?|.*(?:\\.{3}|……)\\s*\\d+|https?://\\S+");
    private static final Pattern EXCEPTION =
            Pattern.compile("例外|除外|除非|否则|仅当|但是|不适用|except\\b|unless\\b");

    private static final Pattern PHRASE = Pattern.compile("(?=(\\p{IsHan}{5}))");

    private PublicExcerpt() {}

    // 有版次或数值限制的查询只可在已核准的同一个正文块内扩展上下文。
    static String extend(String primary, String title, List<Hit> eligible) {
        if (eligible.isEmpty()
                || primary.isBlank()
                || primary.contains(BREAK)
                || primary.length() >= READING_LIMIT) return primary;
        var source = eligible.getFirst();
        for (var hit : eligible) {
            if (!source.documentId().equals(hit.documentId())
                    || source.version() != hit.version()
                    || hit.chunk().ordinal() == 0) continue;
            for (String body : passages(hit.chunk().content(), title)) {
                int start = body.indexOf(primary);
                if (start >= 0 && !body.contains(BREAK))
                    return context(body, start, primary.length());
            }
        }
        return primary;
    }

    // 仅在来源入选后尝试补充。可去掉外围无关句，不把不同块的内容当作连续引文。
    static String enrich(String query, String title, String primary, List<Hit> extraHits) {
        if (primary.isBlank() || extraHits.isEmpty() || primary.length() > READING_LIMIT)
            return primary;
        int oldGap = primary.indexOf(BREAK);
        if (oldGap > 0 && oldGap + BREAK.length() < primary.length())
            return reconsider(
                    primary, query, title, terms(query, normalize(title)), extraHits, oldGap);
        if (primary.contains(BREAK) || primary.length() >= READING_LIMIT) return primary;
        var terms = terms(query, normalize(title));
        var source = extraHits.getFirst();
        String base = normalize(primary);
        int room = READING_LIMIT - primary.length() - BREAK.length();
        var best = new Choice(primary, 0);
        boolean found = false;
        for (var hit : extraHits) {
            if (!source.documentId().equals(hit.documentId()) || source.version() != hit.version())
                continue;
            if (hit.chunk().ordinal() == 0) {
                found |= primary.equals(hit.chunk().content());
                continue;
            }
            String heading = normalize(hit.chunk().heading());
            for (String body : passages(hit.chunk().content(), title)) {
                if (body.contains(BREAK)) continue;
                int pos = body.indexOf(primary);
                if (pos >= 0) {
                    found = true;
                    String expanded = context(body, pos, primary.length());
                    if (!primary.equals(expanded)) {
                        int at = expanded.indexOf(primary);
                        String extra =
                                normalize(
                                        expanded.substring(0, at)
                                                + " "
                                                + expanded.substring(at + primary.length()));
                        double score = 0;
                        // 能补齐原段或接近段落边界时，优先恢复上下文而非并列第二段。
                        int tail = body.length() - pos - primary.length();
                        if (body.length() <= READING_LIMIT
                                || pos > 0 && pos < 120
                                || tail > 0 && tail < 120) score = 8;
                        for (var t : terms)
                            if (t.term.in(extra)) score += t.term.in(base) ? 0.5 : 1;
                        if (score >= 1 && score > best.score) best = new Choice(expanded, score);
                    }
                }
                if (room > 0
                        && (pos < 0 || body.length() > READING_LIMIT)
                        && !base.contains(normalize(body)))
                    best = alternative(best, terms, base, primary, body, heading, room, pos);
            }
        }
        if (!found) return primary;
        int gap = best.text.indexOf(BREAK);
        if (gap < 0) return focus(best.text, terms);
        return focus(primary, terms)
                + BREAK
                + focus(best.text.substring(gap + BREAK.length()), terms);
    }

    // 对已有双段，只以旧摘要未覆盖、与问题连续匹配的短语作为重选依据。
    private static String reconsider(
            String original,
            String query,
            String title,
            List<WeightedTerm> terms,
            List<Hit> hits,
            int gap) {
        String base = original.substring(0, gap), second = original.substring(gap + BREAK.length());
        String all = normalize(original), prior = normalize(second);
        int room = READING_LIMIT - gap - BREAK.length();
        var source = hits.getFirst();
        var phrases =
                PHRASE.matcher(normalize(query))
                        .results()
                        .map(m -> m.group(1))
                        .filter(p -> !all.contains(p))
                        .distinct()
                        .toList();
        var best = new Choice(second, terms.stream().filter(t -> t.term.in(prior)).count());
        boolean firstSeen = false, secondSeen = false;
        for (var hit : hits) {
            if (!source.documentId().equals(hit.documentId())
                    || source.version() != hit.version()
                    || hit.chunk().ordinal() == 0) continue;
            for (var body : passages(hit.chunk().content(), title)) {
                firstSeen |= body.contains(base);
                secondSeen |= body.contains(second);
                if (body.contains(BREAK)) continue;
                for (int start = 0; start < body.length(); start++) {
                    if (start > 0 && "。！？\n".indexOf(body.charAt(start - 1)) < 0) continue;
                    int end = endOfExcerpt(body, start, room);
                    String clause = body.substring(start, end).strip();
                    if (clause.isEmpty() || clause.contains(base) || base.contains(clause))
                        continue;
                    String extra = normalize(clause);
                    if (phrases.stream().noneMatch(extra::contains)) continue;
                    int fresh = 0, shared = 0;
                    for (var t : terms)
                        if (t.term.in(extra)) {
                            if (t.term.in(all)) shared++;
                            else fresh++;
                        }
                    double score = fresh + shared + 2;
                    if (fresh >= 2 && shared > 0 && score > best.score)
                        best = new Choice(clause, score);
                    if (end == body.length()) break;
                }
            }
        }
        return firstSeen && secondSeen
                ? focus(base, terms) + BREAK + focus(best.text, terms)
                : original;
    }

    // 连续保留首末命中间的上下文，只从句子边界收掉首尾无关文字。
    private static String focus(String text, List<WeightedTerm> terms) {
        if (text.length() <= 180) return text;
        int left = -1, right = 0, start = 0;
        boolean follow = false;
        for (int i = 1; i <= text.length(); i++) {
            if (i < text.length() && "。！？\n".indexOf(text.charAt(i - 1)) < 0) continue;
            String sentence = normalize(text.substring(start, i));
            if (!sentence.isBlank()) {
                if (terms.stream().anyMatch(t -> t.term.in(sentence))) {
                    if (left < 0) left = start;
                    right = i;
                    follow = true;
                } else if (follow) {
                    if (i - right <= 40 || EXCEPTION.matcher(sentence).find()) right = i;
                    follow = false;
                }
            }
            start = i;
        }
        if (left < 0) return text;
        if (left < 40) left = 0;
        if (text.length() - right < 40) right = text.length();
        String result = text.substring(left, right).strip();
        return result.length() < 36 ? text : result;
    }

    private static int endOfExcerpt(String body, int start, int room) {
        int end = Math.min(body.length(), start + room);
        if (end < body.length())
            while (end > start && "。！？\n".indexOf(body.charAt(end - 1)) < 0) end--;
        return end;
    }

    // 从段首或完整句边界开始，只保留预算内可完整显示的句子。
    private static Choice alternative(
            Choice best,
            List<WeightedTerm> terms,
            String base,
            String primary,
            String body,
            String heading,
            int room,
            int pos) {
        for (int start = 0; start < body.length(); start++) {
            if (start > 0 && "。！？\n".indexOf(body.charAt(start - 1)) < 0) continue;
            int end = endOfExcerpt(body, start, room);
            if (end <= start || pos >= 0 && end > pos && start < pos + primary.length()) continue;
            String slice = body.substring(start, end).strip();
            String extra = normalize(slice);
            if (base.contains(extra) || extra.contains(base)) continue;
            int shared = 0, novel = 0, section = 0;
            for (var t : terms) {
                if (!t.term.in(extra)) continue;
                if (t.term.in(heading)) section++;
                if (t.term.in(base)) shared++;
                else novel++;
            }
            int all = shared + novel;
            boolean complete = start == 0 && end == body.length();
            // 短定义可由节标题印证；更长的正文必须还覆盖主段未涉及的问题词项。
            boolean topic =
                    complete
                            && (section >= 2 && novel > 0
                                    || novel >= 2 && shared > 0
                                    || section == 1
                                            && base.length() < 100
                                            && (novel > 0 || all == 1));
            boolean distinct = novel >= 2 && all >= 8 || novel > 0 && all >= 10;
            boolean adjacent = pos >= 0 && novel > 0 && all >= 4;
            boolean anchor =
                    end == body.length() && novel >= 2 && all >= 5 && section >= 1 && pos < 0;
            if (!topic && !distinct && !adjacent && !anchor) continue;
            double score = shared + 2 * novel + section;
            if (complete) score += 2;
            if (complete && section == all) score += 2;
            if (complete && all >= 3 && novel >= 2 && section >= 1) score += 1;
            if (section >= 3 && novel >= 1) score += 2;
            if (anchor && !complete) score += 2;
            // 同一句就能解释各命中词时，优先于只在长段中零散提到的词。
            if (novel > 0 && (!complete || all >= 5)) {
                for (String sentence : extra.split("[。！？\\n]+")) {
                    if (sentence.length() > 140) continue;
                    int coverage = 0;
                    for (var t : terms) if (t.term.in(sentence)) coverage++;
                    if (coverage >= 4 && coverage == all) {
                        score += 3;
                        break;
                    }
                }
            }
            if (adjacent) score += 2;
            if (start == 0) score += 1;
            if (score > best.score && (score >= 9 || (complete && section >= 1)))
                best = new Choice(primary + BREAK + slice, score);
            if (end == body.length()) break;
        }
        return best;
    }

    private static String context(String body, int start, int length) {
        int left =
                Math.max(
                        0,
                        Math.min(
                                start - (READING_LIMIT - length) / 2,
                                body.length() - READING_LIMIT));
        int right = Math.min(body.length(), left + READING_LIMIT);
        String extended = window(body, left, right);
        String original = body.substring(start, start + length);
        return extended.contains(original) ? extended : original;
    }

    static String select(String query, String title, String existingSummary, List<Hit> sourceHits) {
        return select(query, title, existingSummary, sourceHits, false);
    }

    /** 仅阅读摘要可另列一段补充条件。两段不能合并为同一条引文。 */
    static String reading(
            String query, String title, String existingSummary, List<Hit> sourceHits) {
        return select(query, title, existingSummary, sourceHits, true);
    }

    private static String select(
            String query,
            String title,
            String existingSummary,
            List<Hit> sourceHits,
            boolean reading) {
        if (sourceHits.isEmpty()) return "";
        var source = sourceHits.getFirst();
        String label = normalize(title);
        var terms = terms(query, label);
        boolean exception = EXCEPTION.matcher(normalize(query)).find();
        var best = new Choice("", 0);
        boolean note = false;
        String lead = null;
        for (var hit : sourceHits) {
            if (!source.documentId().equals(hit.documentId()) || source.version() != hit.version())
                continue;
            var chunk = hit.chunk();
            String text = chunk.content();
            if (chunk.ordinal() == 0) {
                note |= text.equals(existingSummary);
                continue;
            }
            String heading = normalize(chunk.heading());
            double section =
                    terms.stream().filter(t -> t.term.in(heading)).mapToDouble(t -> t.weight).sum();
            for (String body : passages(text, title)) {
                if (lead == null) lead = body;
                best = choose(best, body, terms, section, exception);
            }
        }
        // 只有阅读摘要的来源不伪造正文。仅回退到当前候选中确实出现过的摘要。
        if (best.text.isEmpty()) return note ? existingSummary : "";
        return reading ? supplement(query, terms, best.text, lead) : best.text;
    }

    // 召回只取有限个词。长问题后半句的不同词项只帮助选择摘录，不改变候选资格。
    private static List<WeightedTerm> terms(String query, String label) {
        var head = KnowledgeText.tokens(query);
        var words = new LinkedHashSet<>(head);
        for (String part : CLAUSE.split(query)) {
            if (!part.isBlank()) words.addAll(KnowledgeText.tokens(part));
        }
        return words.stream()
                .map(PublicSourceRanking.Term::new)
                .map(
                        t ->
                                new WeightedTerm(
                                        t,
                                        !head.contains(t.word()) ? 0.25 : t.in(label) ? 0.35 : 1.0))
                .toList();
    }

    // 标题可帮助定位对应小节，但图片、目录项和标题本身不能拿来回答问题。
    private static List<String> passages(String text, String title) {
        var result = new ArrayList<String>();
        int start = 0;
        for (int line = 0; line < text.length(); ) {
            int end = text.indexOf('\n', line);
            if (end < 0) end = text.length();
            String value = text.substring(line, end).strip();
            if (!value.isEmpty()
                    && (value.equalsIgnoreCase(title) || NAVIGATION.matcher(value).matches())) {
                String piece = text.substring(start, line).strip();
                if (!piece.isEmpty()) result.add(piece);
                start = end + 1;
            }
            line = end + 1;
        }
        if (start < text.length()) {
            String piece = text.substring(start).strip();
            if (!piece.isEmpty()) result.add(piece);
        }
        return result;
    }

    // 仅检查上游首个正文片段的开头。补充段不能截断句子、复述主段或挤占主段预算。
    private static String supplement(
            String query, List<WeightedTerm> terms, String primary, String lead) {
        if (lead.contains(primary) || primary.contains(BREAK) || CLAUSE.split(query).length < 2)
            return primary;
        int budget = Math.min(LIMIT, READING_LIMIT - primary.length() - BREAK.length());
        int end = Math.min(lead.length(), budget);
        if (end < lead.length()) {
            while (end > 0 && "。！？\n".indexOf(lead.charAt(end - 1)) < 0) end--;
        }
        String extra = lead.substring(0, end).strip();
        String base = normalize(primary), add = normalize(extra);
        if (extra.contains(BREAK) || base.contains(add) || add.contains(base)) return primary;
        int shared = 0, novel = 0;
        boolean identifier = false;
        for (var item : terms) {
            if (!item.term.in(add)) continue;
            if (item.term.in(base)) shared++;
            else {
                novel++;
                identifier |= item.term.boundary() != null;
            }
        }
        if (shared == 0) return primary;
        // 复合问题有新的技术名词或多个新增词项。正反条件可能共用同一组术语，
        // 此时还需要另一段里出现主段没有的条件标记，避免只因重复主题就追加。
        boolean detail = novel >= 2 && shared + novel >= 5 && (identifier || end == lead.length());
        boolean branch =
                shared >= 2
                        && (novel >= 1 || shared >= 4 && end == lead.length())
                        && CONDITION.matcher(query).find()
                        && CONDITION
                                .matcher(add)
                                .results()
                                .anyMatch(m -> !base.contains(m.group()));
        return detail || branch ? primary + BREAK + extra : primary;
    }

    private record WeightedTerm(PublicSourceRanking.Term term, double weight) {}

    private record Choice(String text, double score) {}

    private static Choice choose(
            Choice best, String body, List<WeightedTerm> terms, double section, boolean exception) {
        if (body.isEmpty()) return best;
        // 以重叠窗口覆盖长段和尾句。只按不同词项计分，正文同分时沿用上游候选次序。
        for (int offset = 0; ; offset += LIMIT / 5) {
            int end = Math.min(body.length(), offset + LIMIT);
            int start = Math.max(0, end - LIMIT);
            String excerpt = window(body, start, end);
            if (!excerpt.isEmpty()) {
                String text = normalize(excerpt);
                double score = 0;
                for (var item : terms) {
                    int at = item.term.indexIn(text);
                    if (at < 0) continue;
                    // 尽量让命中位置前后都有上下文，避免切断条件或紧接着的例外。
                    boolean edge =
                            (start > 0 && at < 36)
                                    || (end < body.length()
                                            && at + item.term.word().length()
                                                    > text.length() - 100);
                    score += edge ? 0.8 * item.weight : item.weight;
                }
                if (score > 0) {
                    if (exception && EXCEPTION.matcher(text).find()) score += 1;
                    score += 0.25 * section;
                    if (score > best.score) best = new Choice(excerpt, score);
                }
            }
            if (end == body.length()) return best;
        }
    }

    // 只移动原文边界，保留空白、换行、Markdown 和大小写。无法取得整句时保留原始子串。
    private static String window(String text, int start, int end) {
        if (start > 0) {
            if (Character.isLowSurrogate(text.charAt(start))) start++;
            for (int i = start; i < start + 48; i++) {
                if ("。！？\n".indexOf(text.charAt(i - 1)) >= 0) {
                    start = i;
                    break;
                }
            }
        }
        if (end < text.length()) {
            if (Character.isHighSurrogate(text.charAt(end - 1))) end--;
            for (int i = end; i > end - 48; i--) {
                if ("。！？\n".indexOf(text.charAt(i - 1)) >= 0) {
                    end = i;
                    break;
                }
            }
        }
        return text.substring(start, end).strip();
    }

    private static String normalize(String text) {
        return text == null
                ? ""
                : Normalizer.normalize(text, Normalizer.Form.NFKC).toLowerCase(Locale.ROOT);
    }
}
