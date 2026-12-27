package cn.edu.whu.zhizhida.knowledge;

import cn.edu.whu.zhizhida.knowledge.api.KnowledgeDocument.Hit;
import cn.edu.whu.zhizhida.knowledge.domain.KnowledgeText;
import java.text.Normalizer;
import java.util.*;
import java.util.regex.Pattern;
import java.util.stream.Collectors;

/** 只在已入选的公共来源内寻找遗漏的正文。候选首轮命中与补查块分开记录。 */
final class PublicPassages {
    private static final int LIMIT = 8;
    private static final Pattern MARKDOWN_TITLE = Pattern.compile("(?m)^#{1,6}\\h+.*$");
    private final Set<String> initial;
    private final Map<String, Set<String>> sections;
    private final List<PublicSourceRanking.Term> terms;

    PublicPassages(String query, List<Hit> ranked) {
        initial = ranked.stream().map(h -> h.chunk().id()).collect(Collectors.toSet());
        sections =
                ranked.stream()
                        .filter(h -> !h.chunk().heading().isBlank())
                        .collect(
                                Collectors.groupingBy(
                                        Hit::documentId,
                                        Collectors.mapping(
                                                h -> h.chunk().heading(), Collectors.toSet())));
        var tokens = new LinkedHashSet<>(KnowledgeText.tokens(query));
        for (String clause : query.split("[,，。；;？！?!]+"))
            tokens.addAll(KnowledgeText.tokens(clause));
        terms = tokens.stream().limit(48).map(PublicSourceRanking.Term::new).toList();
    }

    private record Match(Hit hit, double score) {}

    List<Hit> find(List<Hit> passages, Hit source, String primary) {
        String excerpt = normalize(primary);
        var missing = terms.stream().filter(t -> !t.in(excerpt)).collect(Collectors.toSet());
        var candidates = new ArrayList<Match>();
        var visited = sections.getOrDefault(source.documentId(), Set.of());
        for (var h : passages) {
            if (!h.documentId().equals(source.documentId())
                    || h.version() != source.version()
                    || h.chunk().ordinal() == 0
                    || initial.contains(h.chunk().id())) continue;
            var chunk = h.chunk();
            String body = MARKDOWN_TITLE.matcher(normalize(chunk.content())).replaceAll("");
            String heading = normalize(chunk.heading());
            double score = 0;
            for (var term : terms) {
                if (!term.in(body)) continue;
                score += 1 + (term.in(heading) ? 1.25 : 0) + (missing.contains(term) ? 0.75 : 0);
            }
            // 一两句定义通常比同时提到多个概念的长段命中词少，按正文长度校正。
            // 同等条件下略偏向首轮没有覆盖的章节。
            if (visited.contains(chunk.heading())) score *= 0.9;
            if (score > 0)
                candidates.add(new Match(h, score / Math.sqrt(0.25 + body.length() / 600.0)));
        }
        return candidates.stream()
                .sorted(Comparator.comparingDouble(Match::score).reversed())
                .limit(LIMIT)
                .map(Match::hit)
                .toList();
    }

    private static String normalize(String text) {
        return Normalizer.normalize(text, Normalizer.Form.NFKC).toLowerCase(Locale.ROOT);
    }
}
