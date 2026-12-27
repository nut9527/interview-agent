package cn.edu.whu.zhizhida.knowledge;

import static cn.edu.whu.zhizhida.knowledge.GlobalBudgetCorpus.JSON;

import cn.edu.whu.zhizhida.knowledge.api.KnowledgeDocument.Hit;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.*;

/** 按冻结候选在本机还原摘要。与 MCP 实收的完整引用数组摘要一致后，才按预标引文序号比对。 */
final class SourceQuotes {
    private static final String GAP = "\n〔节选间隔〕\n";
    record Segments(int references, int split, List<String> secondOnly) {}

    public static void main(String[] args) throws Exception {
        var dir = Path.of(args[0]);
        var version = args[1];
        var file = version.equals("after") && Files.exists(dir.resolve("after-pool.json"))
                ? "after-pool.json" : "pool.json";
        var pool = JSON.readValue(Files.readString(dir.resolve(file)),SourcePool.Pool.class);
        var docs = List.of(JSON.readValue(Files.readString(dir.resolve("documents.json")),
                GlobalLibraryStore.Doc[].class));
        var inspector = new SourcePool.Inspector(docs);
        var report = new LinkedHashMap<String,List<String>>();
        var segments = new LinkedHashMap<String,Segments>();
        try (var index = new PublicReferenceSearch(docs)) {
            var chunks = new HashMap<String,Hit>();
            for (var h : index.candidates()) if (chunks.put(h.chunk().id(),h)!=null)
                throw new IllegalStateException("Duplicate chunk");
            for (var mode : List.of("hybrid","bm25f")) {
                var groups = JSON.readTree(Files.readString(dir.resolve(version+"-"+mode+".json")));
                var rows = groups.get(groups.size()-1).path("rows");
                var visible = new ArrayList<String>();
                var secondOnly = new ArrayList<String>();
                int references=0, split=0;
                if (rows.size()!=pool.cases().size()) throw new IllegalStateException("Missing row");
                for (int n=0; n<rows.size(); n++) {
                    var q = pool.cases().get(n);
                    var live = rows.get(n);
                    if (!q.id().equals(live.path("id").asString())) throw new IllegalStateException("Wrong order");
                    if (!live.path("error").isNull()) continue;
                    String route = live.path("route").asString();
                    var ranked = (route.equals("hybrid") ? q.hybrid() : q.bm25f()).stream().map(c -> {
                        var h = Objects.requireNonNull(chunks.get(c.chunk()));
                        return new Hit(h.documentId(),h.title(),h.sourceName(),h.version(),h.chunk(),c.score());
                    }).toList();
                    var result = (PublicReferenceSearch.Result)inspector.result.invoke(index,route,ranked,q.query(),3);
                    var digest = PublicReferenceSearch.sha256(JSON.writeValueAsString(result.references()));
                    if (!digest.equals(live.path("responseDigest").asString()))
                        throw new IllegalStateException("MCP replay mismatch "+q.id());
                    references += result.references().size();
                    for (var ref : result.references()) if (ref.summary().contains(GAP)) split++;
                    for (int i=0; i<q.gold().size(); i++) {
                        var g = q.gold().get(i);
                        for (var ref : result.references()) {
                            if (!ref.url().equals(inspector.docs.get(g.doc()).url())) continue;
                            var parts=ref.summary().split(GAP,-1);
                            if (parts.length>2) throw new IllegalStateException("Unexpected excerpt count");
                            boolean first=parts[0].contains(g.text());
                            boolean second=parts.length==2 && parts[1].contains(g.text());
                            var key=q.id()+"#"+(i+1);
                            if (first || second) visible.add(key);
                            if (!first && second) secondOnly.add(key);
                        }
                    }
                }
                report.put(mode,visible);
                segments.put(mode,new Segments(references,split,secondOnly));
            }
        }
        Files.writeString(dir.resolve(version+"-quotes.json"),JSON.writeValueAsString(report));
        Files.writeString(dir.resolve(version+"-segments.json"),JSON.writeValueAsString(segments));
        System.out.println("Verified exact reference digests for "+version);
    }
}
