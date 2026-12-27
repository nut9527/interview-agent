package cn.edu.whu.zhizhida.knowledge;

import static cn.edu.whu.zhizhida.knowledge.GlobalBudgetCorpus.JSON;

import cn.edu.whu.zhizhida.knowledge.api.KnowledgeDocument.Hit;
import java.lang.reflect.Method;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.*;

/** 用实测源码和候选复原 MCP 数组。补查必须来自前三来源的同版本原始分块。 */
final class SourceSupport {
    private static final String GAP = "\n〔节选间隔〕\n";
    record Proof(String id, int supplement, List<Integer> extra, List<Integer> visible, List<Integer> second,
                 int split, int longest, int outsideBody, int outsideBodyAndNote, boolean restricted,
                 int maxPerSource,int restrictedOffBlock) {}

    @SuppressWarnings("unchecked")
    private static Proof check(PublicReferenceSearch index, SourcePool.Inspector inspector, Method method,
            Map<String,GlobalLibraryStore.Doc> docs, Map<String,Hit> chunks, SourcePool.Row q,
            String mode, String digest) throws Exception {
        var input=mode.equals("hybrid")?q.hybrid():q.bm25f();
        var ranked=input.stream().map(c -> {
            var h=Objects.requireNonNull(chunks.get(c.chunk()));
            return new Hit(h.documentId(),h.title(),h.sourceName(),h.version(),h.chunk(),c.score());
        }).toList();
        if (!SourcePool.snapshot(ranked).equals(input)) throw new IllegalStateException("Stale candidate "+q.id());
        var result=(PublicReferenceSearch.Result)inspector.result.invoke(index,mode,ranked,q.query(),3);
        if (!PublicReferenceSearch.sha256(JSON.writeValueAsString(result.references())).equals(digest))
            throw new IllegalStateException("MCP replay mismatch "+q.id());
        var sources=index.select(ranked,q.query()).stream().limit(3).toList();
        var top=new LinkedHashMap<String,String[]>();
        boolean restricted=new PublicAnswerScope(q.query()).restricted();
        int split=0,longest=0,outside=0,unknown=0,offBlock=0;
        for (int i=0;i<sources.size();i++) {
            var s=sources.get(i);
            var d=docs.get(s.id());
            var ref=result.references().get(i);
            if (!s.summary().equals(ref.summary()) || !inspector.docs.get(s.id()).url().equals(ref.url()))
                throw new IllegalStateException("Selected source changed "+q.id());
            var parts=ref.summary().split(GAP,-1);
            if (parts.length>2 || top.put(s.id(),parts)!=null) throw new IllegalStateException("Invalid selection");
            if (parts.length==2) split++;
            longest=Math.max(longest,ref.summary().length());
            for(var part:parts) {
                if (part.isBlank()) throw new IllegalStateException("Empty segment");
                if (restricted && input.stream().noneMatch(c->c.doc().equals(s.id())&&c.content().contains(part)))
                    offBlock++;
                if (d.content().contains(part)) continue;
                outside++;
                if (d.meta().summary()==null || !d.meta().summary().contains(part)) unknown++;
            }
        }
        if (top.size()!=result.references().size()) throw new IllegalStateException("MCP count mismatch");
        var more=method==null?List.<Hit>of():(List<Hit>)method.invoke(index,ranked,q.query());
        var ids=new HashSet<String>();
        var bySource=new HashMap<String,Integer>();
        for(var h:ranked) ids.add(h.chunk().id());
        for(var h:more) {
            var original=Objects.requireNonNull(chunks.get(h.chunk().id()));
            bySource.merge(h.documentId(),1,Integer::sum);
            if(!top.containsKey(h.documentId()) || !h.documentId().equals(original.documentId())
                    || h.version()!=original.version() || !h.chunk().equals(original.chunk()) || !ids.add(h.chunk().id()))
                throw new IllegalStateException("Invalid supplemental hit "+q.id());
        }
        var extra=new ArrayList<Integer>();
        var visible=new ArrayList<Integer>();
        var second=new ArrayList<Integer>();
        for(int i=0;i<q.gold().size();i++) {
            var g=q.gold().get(i);
            if (more.stream().anyMatch(h->h.documentId().equals(g.doc()) && h.chunk().content().contains(g.text())))
                extra.add(i+1);
            var parts=top.get(g.doc());
            if(parts==null) continue;
            boolean first=parts[0].contains(g.text());
            boolean last=parts.length==2 && parts[1].contains(g.text());
            if(first || last) visible.add(i+1);
            if(!first && last) second.add(i+1);
        }
        return new Proof(q.id(),more.size(),extra,visible,second,split,longest,outside,unknown,restricted,
                bySource.values().stream().mapToInt(Integer::intValue).max().orElse(0),offBlock);
    }

    public static void main(String[] args) throws Exception {
        var dir=Path.of(args[0]);
        var version=args[1];
        var docs=List.of(JSON.readValue(Files.readString(dir.resolve("documents.json")),GlobalLibraryStore.Doc[].class));
        var corpus=new HashMap<String,GlobalLibraryStore.Doc>();
        for(var doc:docs) corpus.put(doc.id(),doc);
        var inspector=new SourcePool.Inspector(docs);
        Method method=null;
        if (version.equals("after") || Files.exists(dir.resolve("dev2-pool.json"))) {
            method=PublicReferenceSearch.class.getDeclaredMethod("supplemental",List.class,String.class);
            method.setAccessible(true);
        }
        var output=new LinkedHashMap<String,List<Proof>>();
        try(var index=new PublicReferenceSearch(docs)) {
            var chunks=new HashMap<String,Hit>();
            for(var h:index.candidates()) if(chunks.put(h.chunk().id(),h)!=null)
                throw new IllegalStateException("Duplicate chunk");
            for(var route:List.of("hybrid","bm25f")) {
                var file=version+"-"+route;
                var pool=JSON.readValue(Files.readString(dir.resolve(file+"-support.json")), SourcePool.Pool.class);
                if(!pool.docs().equals(List.copyOf(inspector.docs.values()))) throw new IllegalStateException("Corpus changed");
                var data=pool.cases().iterator();
                for(var group:JSON.readTree(Files.readString(dir.resolve(file+".json")))) {
                    String phase=group.path("phase").asString();
                    if(phase.equals("warm")) continue;
                    var proof=new ArrayList<Proof>();
                    for(var live:group.path("rows")) {
                        var q=data.next();
                        if(!q.id().equals(live.path("id").asString())) throw new IllegalStateException("Order changed");
                        if(live.path("error").isNull()) proof.add(check(index,inspector,method,corpus,chunks,q,
                                live.path("route").asString(),live.path("responseDigest").asString()));
                    }
                    output.put(phase,proof);
                }
                if (data.hasNext()) throw new IllegalStateException("Unmatched candidate");
            }
        }
        Files.writeString(dir.resolve(version+"-proof.json"),JSON.writeValueAsString(output));
        System.out.println("Verified "+output.values().stream().mapToInt(List::size).sum()+" successful MCP responses");
    }
}
