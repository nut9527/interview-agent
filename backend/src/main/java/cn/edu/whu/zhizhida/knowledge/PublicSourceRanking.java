package cn.edu.whu.zhizhida.knowledge;

import cn.edu.whu.zhizhida.knowledge.PublicReferenceSearch.Reference;
import cn.edu.whu.zhizhida.knowledge.api.KnowledgeDocument.Hit;
import cn.edu.whu.zhizhida.knowledge.domain.KnowledgeText;
import java.io.IOException;
import java.io.UncheckedIOException;
import java.text.Normalizer;
import java.util.*;
import java.util.regex.Pattern;
import java.util.stream.Collectors;

/** 只对前 30 块中出现的公共来源排序。目录与章节可以帮助定位，不能单靠标题回答事实问题。 */
final class PublicSourceRanking {
    private static final Pattern COMPOUND = Pattern.compile("[a-z0-9]+(?:[._-][a-z0-9]+)+");
    private static final Pattern MODIFIER =
            Pattern.compile("^\\s*((?![的会能可和或在是否有了与为被])\\p{IsHan}{2})");
    private static final Pattern SUBJECT = Pattern.compile("^\\p{IsHan}{3}");
    private static final Pattern PHRASE = Pattern.compile("(?=(\\p{IsHan}{4}))");
    private static final Pattern CHAPTER =
            Pattern.compile("书中|摘录|PDF|第[0-9.]+[章节]|篇|两节", Pattern.CASE_INSENSITIVE);
    private static final Pattern MARKDOWN_TITLE = Pattern.compile("(?m)^#{1,6}\\h+.*$");

    record Source(String id, boolean exactTitle, double score, String summary) {}

    record Selection(List<Source> sources, List<Hit> supplemental) {}

    record Document(Reference ref, String label, List<String> keywords) {
        static Document from(GlobalLibraryStore.Doc doc, String url) {
            var meta = doc.meta();
            String label = meta.origin();
            // 按已发布的内置条目补上书名、版次等展示信息，不把它们拼入正文或向量输入。
            if (doc.key().startsWith("seed:")) {
                var entry = Catalog.SEEDS.get(doc.key());
                if (entry != null
                        && entry.sourceName().equals(meta.origin())
                        && Objects.equals(
                                entry.referenceTitle() == null
                                        ? entry.title()
                                        : entry.referenceTitle(),
                                meta.title())) label = entry.sourceLabel() + " " + entry.title();
            }
            return new Document(
                    new Reference(meta.title(), url, meta.summary()), label, meta.terms());
        }
    }

    private static final class Catalog {
        static final Map<String, ReferenceLibrary.Entry> SEEDS = load();

        private static Map<String, ReferenceLibrary.Entry> load() {
            try {
                return new ReferenceLibrary()
                        .entries().stream()
                                .collect(
                                        Collectors.toUnmodifiableMap(
                                                e -> "seed:" + e.id(), e -> e));
            } catch (IOException ex) {
                throw new UncheckedIOException(ex);
            }
        }
    }

    record Term(String word, Pattern boundary) {
        Term(String word) {
            this(
                    word,
                    word.matches("[a-z0-9_.-]+")
                            ? Pattern.compile(
                                    "(?<![a-z0-9_])" + Pattern.quote(word) + "(?![a-z0-9_])")
                            : null);
        }

        boolean in(String text) {
            return indexIn(text) >= 0;
        }

        int indexIn(String text) {
            if (boundary == null) return text.indexOf(word);
            var match = boundary.matcher(text);
            return match.find() ? match.start() : -1;
        }
    }

    private final String query;
    private final PublicAnswerScope scope;
    private final List<List<Term>> groups;
    private final List<Term> identifiers;
    private final List<Compound> compounds;
    private final boolean chapter;
    private final List<String> phrases;
    private final String subject;

    // 整体匹配带连字符、点或下划线的技术名。若紧跟中文限定词，要求两者出现在同一块中，
    // 以区分仅提到名称的概览与解释其用途、指标的章节。多次重复同一名称不累加。
    private record Compound(Term term, String modifier, boolean option) {
        static Compound parse(String word, String suffix) {
            var next = MODIFIER.matcher(suffix);
            String modifier = word.contains("-") && next.find() ? next.group(1) : "";
            return new Compound(
                    new Term(word), modifier, word.matches("[a-z0-9]{2,}[-_][a-z0-9]{2,}"));
        }

        double score(String body, boolean note) {
            if (!term.in(body)) return 0;
            if (!modifier.isEmpty() && (note || !body.contains(modifier))) return 0.25;
            double value = modifier.isEmpty() ? 1.5 : 2.5;
            return option && !note ? value + 1.5 : value;
        }
    }

    PublicSourceRanking(String query) {
        this.query = normalize(query);
        scope = new PublicAnswerScope(query);
        groups =
                KnowledgeText.groups(query).stream()
                        .map(group -> group.stream().map(Term::new).toList())
                        .toList();
        identifiers =
                groups.stream()
                        .flatMap(Collection::stream)
                        .filter(t -> t.word.length() > 2 && t.boundary != null && t.in(this.query))
                        .toList();
        compounds =
                COMPOUND.matcher(this.query)
                        .results()
                        .map(m -> Compound.parse(m.group(), this.query.substring(m.end())))
                        .distinct()
                        .toList();
        chapter = CHAPTER.matcher(query).find();
        phrases = PHRASE.matcher(this.query).results().map(m -> m.group(1)).distinct().toList();
        var prefix = SUBJECT.matcher(this.query);
        subject = prefix.find() ? prefix.group() : "";
    }

    Selection select(
            List<Hit> ranked,
            Map<String, Document> documents,
            boolean global,
            List<Hit> notes,
            Map<String, List<Hit>> passages,
            int displayLimit) {
        if (groups.isEmpty() || ranked.isEmpty()) return new Selection(List.of(), List.of());
        // 摘要只提供有上限的加分，不引入池外来源，也不能让弱匹配绕过正文检查。
        var topics = KnowledgeText.rank(notes, query, 12);
        Map<String, Double> bonus = new HashMap<>();
        for (int i = 0; i < topics.size(); i++)
            bonus.put(topics.get(i).documentId(), 3.0 / (4 + i));
        var bySource =
                ranked.stream()
                        .collect(
                                Collectors.groupingBy(
                                        Hit::documentId, LinkedHashMap::new, Collectors.toList()));
        var sources = new ArrayList<Source>();
        var accepted = new HashMap<String, List<Hit>>();
        // 只在少数文档中出现的标识符有助于保留复合问题的另一部分，按来源计数而非按块计数。
        var rare = rareIdentifiers(bySource);
        int rank = 0;
        for (var entry : bySource.entrySet()) {
            String id = entry.getKey();
            double prior = 12.0 / (++rank + 5) + bonus.getOrDefault(id, 0.0);
            var eligible = new ArrayList<Hit>();
            var source = match(documents.get(id), entry.getValue(), global, prior, rare, eligible);
            if (source != null) {
                sources.add(source);
                accepted.put(id, eligible);
            }
        }
        sources.sort(
                Comparator.comparing(Source::exactTitle)
                        .thenComparingDouble(Source::score)
                        .reversed());
        var extra = new ArrayList<Hit>();
        if (global && !sources.isEmpty()) {
            // 限定排名后再补查。只改已选来源的摘录，不增加来源或改变门槛和分数。
            var lookup = new PublicPassages(query, ranked);
            for (int i = 0; i < Math.min(displayLimit, sources.size()); i++) {
                var s = sources.get(i);
                var initial = accepted.get(s.id());
                var title = documents.get(s.id()).ref().title();
                String summary;
                if (scope.restricted()) {
                    summary = PublicExcerpt.extend(s.summary(), title, initial);
                } else {
                    var more =
                            lookup.find(
                                    passages.getOrDefault(s.id(), List.of()),
                                    initial.getFirst(),
                                    s.summary());
                    extra.addAll(more);
                    initial.addAll(more);
                    summary = PublicExcerpt.enrich(query, title, s.summary(), initial);
                }
                sources.set(i, new Source(s.id(), s.exactTitle(), s.score(), summary));
            }
        }
        return new Selection(List.copyOf(sources), List.copyOf(extra));
    }

    private List<Term> rareIdentifiers(Map<String, List<Hit>> bySource) {
        if (chapter || identifiers.isEmpty()) return List.of();
        var counts = new HashMap<Term, Integer>();
        for (var hits : bySource.values()) {
            var matched = new HashSet<Term>();
            for (var hit : hits) {
                String body = normalize(hit.chunk().content());
                for (var term : identifiers) if (term.in(body)) matched.add(term);
            }
            for (var term : matched) counts.merge(term, 1, Integer::sum);
        }
        return identifiers.stream().filter(t -> counts.getOrDefault(t, 0) <= 3).toList();
    }

    private Source match(
            Document doc,
            List<Hit> hits,
            boolean global,
            double prior,
            List<Term> rare,
            List<Hit> eligible) {
        var ref = doc.ref();
        String title = normalize(ref.title());
        String label = doc.label() + " " + title;
        int best = 0;
        boolean section = false;
        double compoundScore = 0;
        boolean precise = false;
        boolean focused = false;
        for (var hit : hits) {
            var chunk = hit.chunk();
            String body = normalize(MARKDOWN_TITLE.matcher(chunk.content()).replaceAll(""));
            if (!scope.accepts(label, body)) continue;
            // 对目录显式登记的短词，允许检索其阅读卡片，例如只写了“99 百分位”的 p99 摘要。
            if (chunk.ordinal() == 0 && doc.keywords().stream().anyMatch(query::equalsIgnoreCase)) {
                eligible.add(hit);
                best = Math.max(best, groups.size());
                continue;
            }
            if (count(body) == 0) continue;
            eligible.add(hit);
            String heading = normalize(chunk.heading());
            for (var term : compounds)
                compoundScore = Math.max(compoundScore, term.score(body, chunk.ordinal() == 0));
            if (chunk.ordinal() != 0) {
                precise |= rare.stream().anyMatch(t -> t.in(body));
                focused |= phrases.stream().anyMatch(p -> title.contains(p) && heading.contains(p));
            }
            section |= chunk.ordinal() != 0 && hasIdentifier(heading);
            best = Math.max(best, count(body + " " + heading));
        }
        if (best < Math.min(2, groups.size())) return null;
        String summary = ref.summary();
        if (global) {
            // 具体版次、日期或数值的依据须落在同一段内。
            summary =
                    scope.restricted()
                            ? PublicExcerpt.select(query, ref.title(), summary, eligible)
                            : PublicExcerpt.reading(query, ref.title(), summary, eligible);
        }
        if (summary == null || summary.isBlank() || !scope.accepts(label, summary)) return null;
        // 保留原始来源次序的先验。长文的重复命中不累加，只看同一片段覆盖的不同概念。
        double score = prior + 0.10 * Math.min(best, 8) + 0.15 * Math.min(3, count(title));
        if (chapter && label.contains("PDF")) score += 2;
        score += compoundScore;
        if (precise) score += 1;
        if (focused) score += 1.5;
        if (!subject.isEmpty() && title.contains(subject)) score += 0.5;
        if (best > 8) score += Math.min(0.8, 0.18 * (best - 8));
        if (hasIdentifier(title)) score += 0.5;
        if (section) score += 0.4;
        // 目录中有专题词表的来源，要求实际摘要或章节也能印证主题。
        if (ref.summary() != null && !doc.keywords().isEmpty()) {
            String note = normalize(ref.summary());
            if (identifiers.isEmpty() && best >= 2) score += 0.35;
            if (count(note) > 0 || section) score += 0.6;
            if (hasIdentifier(note)) score += 1.0;
        }
        String main = title.substring(title.lastIndexOf('·') + 1).strip();
        if (identifiers.stream().anyMatch(t -> t.indexIn(main) == 0)) score += 0.7;
        if (identifiers.stream().anyMatch(t -> t.word().length() >= 6 && t.indexIn(main) == 0))
            score += 0.6;
        return new Source(hits.getFirst().documentId(), title.equals(query), score, summary);
    }

    private int count(String text) {
        int matches = 0;
        for (var group : groups) if (group.stream().anyMatch(t -> t.in(text))) matches++;
        return matches;
    }

    private boolean hasIdentifier(String text) {
        return identifiers.stream().anyMatch(t -> t.in(text));
    }

    private static String normalize(String text) {
        return Normalizer.normalize(text, Normalizer.Form.NFKC).toLowerCase(Locale.ROOT).strip();
    }
}
