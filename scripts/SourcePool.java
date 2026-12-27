package cn.edu.whu.zhizhida.knowledge;

import static cn.edu.whu.zhizhida.knowledge.GlobalBudgetCorpus.JSON;

import cn.edu.whu.zhizhida.knowledge.GlobalTokenBudget.Question;
import cn.edu.whu.zhizhida.knowledge.api.KnowledgeDocument.Hit;
import cn.edu.whu.zhizhida.knowledge.domain.KnowledgeText;
import io.micrometer.core.instrument.simple.SimpleMeterRegistry;
import java.lang.reflect.Method;
import java.nio.file.Files;
import java.nio.file.Path;
import java.text.Normalizer;
import java.time.Duration;
import java.util.*;

/** 只在本次临时目录写候选正文。正式报告只取题号、计数、排名和不可逆摘要。 */
final class SourcePool {
    record Candidate(String doc, String chunk, String heading, String content, String title,
                     int start, int end, int score, int ordinal) {}
    record Gold(String doc, String text, int start, String heading) {}
    record Doc(String id, String title, String url, String summary, List<String> terms, String origin) {}
    record Ranked(String doc, int rank, boolean pass, boolean correct, String summary) {}
    record Row(String id, String query, List<Gold> gold, List<Candidate> hybrid,
               List<Candidate> bm25f, Map<String,List<Ranked>> old) {}
    record Pool(List<Doc> docs, List<Row> cases) {}

    static String normalize(String text) {
        return Normalizer.normalize(text, Normalizer.Form.NFKC).strip();
    }

    static List<Question> controls(List<GlobalLibraryStore.Doc> docs, String name) throws Exception {
        var seeds = new HashMap<String,GlobalLibraryStore.Doc>();
        for (var d : docs) seeds.put(d.key(),d);
        var set = new ArrayList<Question>();
        for (var row : JSON.readTree(Files.readString(Path.of(System.getProperty(name))))) {
            String id=row.path("id").asString();
            var labels=new ArrayList<GlobalTokenBudget.Evidence>();
            for (var target:row.path("expected")) {
                var doc=Objects.requireNonNull(seeds.get("seed:"+target.asString()),"Missing source "+id);
                var a=row.path("anchor");
                int offset=a.path("start").asInt();
                String text=doc.content().substring(offset,a.path("end").asInt());
                if(text.isBlank() || !PublicReferenceSearch.sha256(text).equals(a.path("sha256").asString()))
                    throw new IllegalStateException("Control anchor changed "+id);
                labels.add(new GlobalTokenBudget.Evidence(doc.id(),"",offset,text));
            }
            set.add(new Question(id,name,name,name,name,row.path("question").asString(),labels));
        }
        return set;
    }

    static List<Candidate> snapshot(List<Hit> hits) {
        return hits.stream().map(h -> {
            var c = h.chunk();
            return new Candidate(h.documentId(), c.id(), c.heading(), c.content(), h.title(),
                    c.startOffset(), c.endOffset(), h.score(), c.ordinal());
        }).toList();
    }

    static final class Inspector {
        final Map<String, Doc> docs = new LinkedHashMap<>();
        final Method result;

        Inspector(List<GlobalLibraryStore.Doc> corpus) throws Exception {
            for (var d : corpus) {
                var m = d.meta();
                String url = m.url() == null ? "/knowledge?reference=global-" + d.hash() : m.url();
                docs.put(d.id(), new Doc(d.id(),m.title(),url,m.summary(),m.terms(),m.origin()));
            }
            result = PublicReferenceSearch.class.getDeclaredMethod(
                    "result",String.class,List.class,String.class,int.class);
            result.setAccessible(true);
        }

        List<Ranked> inspect(PublicReferenceSearch index, String mode, Question q, List<Hit> ranked)
                throws Exception {
            var expanded = (PublicReferenceSearch.Result)result.invoke(index,mode,ranked,normalize(q.query()),30);
            var unique = ranked.stream().map(Hit::documentId).distinct().toList();
            var order = new HashMap<String,Integer>();
            var gold = new HashSet<String>();
            for (var e : q.evidence()) gold.add(e.doc());
            for (var reference : expanded.references()) {
                var ids = unique.stream().filter(k -> docs.get(k).url().equals(reference.url())
                        && docs.get(k).title().equals(reference.title())).toList();
                if (ids.size() != 1 || order.put(ids.getFirst(),order.size()+1) != null)
                    throw new IllegalStateException("Ambiguous public source " + q.id());
            }
            return unique.stream().map(doc -> {
                int rank = order.getOrDefault(doc,0);
                return new Ranked(doc,rank,rank>0,gold.contains(doc),
                        rank>0 ? expanded.references().get(rank-1).summary() : null);
            }).toList();
        }
    }

    public static void main(String[] args) throws Exception {
        var set = new GlobalTokenBudget("new");
        var corpus = set.corpus;
        corpus.requireComplete();
        var inspector = new Inspector(corpus.documents);
        var rows = new ArrayList<Row>();
        var metrics = new SimpleMeterRegistry();
        try (var index = new PublicReferenceSearch(corpus.documents);
                var workers = java.util.concurrent.Executors.newFixedThreadPool(2)) {
            // 预生成候选不计入 MCP 延迟。固定取得向量排名，验收仍使用生产的 1 秒截止。
            var engine = new HybridKnowledgeSearch(corpus.vectors,metrics,
                    new KnowledgeRetrievalSettings(),Duration.ofSeconds(10));
            var tasks = new ArrayList<java.util.concurrent.Callable<Row>>();
            var all=new ArrayList<>(set.withNegatives());
            int original=all.size();
            if (System.getProperty("development")!=null) all.addAll(controls(corpus.documents,"development"));
            int firstBatch=all.size();
            if (System.getProperty("development2")!=null) all.addAll(controls(corpus.documents,"development2"));
            for (var q : all) tasks.add(() -> {
                String key = normalize(q.query());
                var ranked = engine.searchPublic(corpus.snapshots,corpus.hits,key,30);
                if (ranked.fallback()) ranked = engine.searchPublic(corpus.snapshots,corpus.hits,key,30);
                if (ranked.fallback()) throw new IllegalStateException("Missing hybrid ranking " + q.id());
                var lexical = KnowledgeText.rank(corpus.hits,key,30);
                var gold = q.evidence().stream().map(e -> new Gold(e.doc(),e.text(),e.start(),e.heading())).toList();
                return new Row(q.id(),key,gold,snapshot(ranked.hits()),snapshot(lexical),
                        Map.of("hybrid",inspector.inspect(index,"hybrid",q,ranked.hits()),
                               "bm25f",inspector.inspect(index,"bm25f",q,lexical)));
            });
            Files.writeString(Path.of("/out/documents.json"),JSON.writeValueAsString(corpus.documents));
            for (var task : workers.invokeAll(tasks.subList(0,original))) rows.add(task.get());
            Files.writeString(Path.of("/out/pool.json"),
                    JSON.writeValueAsString(new Pool(List.copyOf(inspector.docs.values()),rows)));
            System.out.println("pool="+rows.size()+" docs="+corpus.documents.size());
            if(firstBatch>original) {
                rows.clear();
                for (var task:workers.invokeAll(tasks.subList(original,firstBatch))) rows.add(task.get());
                Files.writeString(Path.of("/out/dev-pool.json"),
                        JSON.writeValueAsString(new Pool(List.copyOf(inspector.docs.values()),rows)));
                System.out.println("development="+rows.size());
            }
            if(all.size()>firstBatch) {
                rows.clear();
                for (var task:workers.invokeAll(tasks.subList(firstBatch,tasks.size()))) rows.add(task.get());
                Files.writeString(Path.of("/out/dev2-pool.json"),
                        JSON.writeValueAsString(new Pool(List.copyOf(inspector.docs.values()),rows)));
                System.out.println("development2="+rows.size());
            }
        } finally {
            metrics.close();
        }
    }
}
