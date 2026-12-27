package cn.edu.whu.zhizhida.knowledge;

import cn.edu.whu.zhizhida.knowledge.api.KnowledgeDocument.Hit;
import cn.edu.whu.zhizhida.knowledge.domain.KnowledgeText;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;

/** 两路排名融合之后，给被挤掉的技术术语专题保留正文。只用本次已核对范围的词项候选。 */
final class PublicCandidateCoverage {
    private PublicCandidateCoverage() {}

    static List<Hit> retain(List<Hit> selected, List<Hit> lexical, String query) {
        if (selected.isEmpty() || lexical.isEmpty()) return selected;
        var terms =
                KnowledgeText.tokens(query).stream()
                        .filter(t -> t.matches("[a-z][a-z0-9_]{2,}"))
                        .map(PublicSourceRanking.Term::new)
                        .filter(t -> t.in(query.toLowerCase(Locale.ROOT)))
                        .toList();
        if (terms.isEmpty()) return selected;
        var represented = new HashSet<String>();
        var replaceable = new ArrayList<Integer>();
        for (int i = 0; i < selected.size(); i++) {
            // 同一来源首块和前半段排名不动，只让出尾部的重复名额。
            if (!represented.add(selected.get(i).documentId()) && i >= selected.size() / 2)
                replaceable.add(i);
        }
        if (replaceable.isEmpty()) return selected;
        var result = new ArrayList<>(selected);
        var restored = new HashSet<String>();
        for (var hit : lexical) {
            if (represented.contains(hit.documentId()) || hit.chunk().ordinal() == 0) continue;
            String title = hit.title().toLowerCase(Locale.ROOT);
            String body = hit.chunk().content().toLowerCase(Locale.ROOT);
            for (var term : terms) {
                if (restored.contains(term.word()) || !term.in(title) || !term.in(body)) continue;
                result.set(replaceable.removeLast(), hit);
                represented.add(hit.documentId());
                restored.add(term.word());
                break;
            }
            if (replaceable.isEmpty() || restored.size() == terms.size()) break;
        }
        return List.copyOf(result);
    }
}
