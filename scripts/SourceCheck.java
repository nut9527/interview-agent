package cn.edu.whu.zhizhida.knowledge;

import static cn.edu.whu.zhizhida.knowledge.GlobalBudgetCorpus.JSON;
import static org.mockito.Mockito.*;

import cn.edu.whu.zhizhida.ai.KnowledgeVectorConfiguration;
import cn.edu.whu.zhizhida.ai.LangChain4jReferenceClient;
import cn.edu.whu.zhizhida.ai.api.GlobalVectorFactory;
import cn.edu.whu.zhizhida.common.execution.RunFailureException;
import cn.edu.whu.zhizhida.knowledge.GlobalTokenBudget.Question;
import cn.edu.whu.zhizhida.knowledge.api.KnowledgeDocument.Hit;
import cn.edu.whu.zhizhida.knowledge.domain.KnowledgeText;
import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.Connection;
import java.sql.DriverManager;
import java.util.*;
import java.util.concurrent.*;

/** 只检查本次临时全库。客户端请求、后端排序与来源得分分别取样。 */
final class SourceCheck {
    private final GlobalTokenBudget fixture = new GlobalTokenBudget("new");
    private final PublicReferenceSearch index = new PublicReferenceSearch(fixture.corpus.documents);
    private final SourcePool.Inspector inspector = new SourcePool.Inspector(fixture.corpus.documents);
    private final Map<String,SourcePool.Row> frozen = new HashMap<>();
    private final Map<String,List<SourcePool.Candidate>> captured = new LinkedHashMap<>();
    private final Map<String,List<String>> expected = new LinkedHashMap<>();
    private final String independent = System.getProperty("independent");
    private final boolean support = System.getProperty("development")!=null;
    private final List<SourcePool.Row> measured = new ArrayList<>();
    private final List<Question> development = new ArrayList<>(), development2 = new ArrayList<>(), blind = new ArrayList<>();
    private boolean compareNewPool;
    private final Map<String,HybridKnowledgeSearch.Ranking> ranks = new ConcurrentHashMap<>();
    private final List<LangChain4jReferenceClient> clients = new ArrayList<>();
    private final boolean lexical;
    private final List<Group> groups = new ArrayList<>();

    SourceCheck(boolean lexical) throws Exception {
        this.lexical = lexical;
        fixture.corpus.requireComplete();
        var pool = JSON.readValue(Files.readString(Path.of("/out/pool.json")), SourcePool.Pool.class);
        for (var row : pool.cases()) frozen.put(row.id(),row);
        if (frozen.size()!=151 || !List.copyOf(inspector.docs.values()).equals(pool.docs()))
            throw new IllegalStateException("Snapshot changed");
        if (support) {
            var dev=JSON.readValue(Files.readString(Path.of("/out/dev-pool.json")),SourcePool.Pool.class);
            for(var row:dev.cases()) frozen.put(row.id(),row);
            development.addAll(SourcePool.controls(fixture.corpus.documents,"development"));
            if(System.getProperty("development2")!=null) {
                var previous=JSON.readValue(Files.readString(Path.of("/out/dev2-pool.json")),SourcePool.Pool.class);
                for(var row:previous.cases()) frozen.put(row.id(),row);
                development2.addAll(SourcePool.controls(fixture.corpus.documents,"development2"));
                if(development2.size()!=48) throw new IllegalStateException("Expected second development set");
            }
            blind.addAll(SourcePool.controls(fixture.corpus.documents,"blind"));
            for (var q:blind) {
                var docs=q.evidence().stream().map(GlobalTokenBudget.Evidence::doc).distinct().toList();
                if (frozen.containsKey(q.id()) || expected.put(q.id(),docs)!=null)
                    throw new IllegalStateException("Repeated blind id");
            }
            if (development.size()!=36 || blind.size()!=48 || frozen.size()!=187+development2.size())
                throw new IllegalStateException("Control set changed");
        }
        if (!lexical) {
            // 通过生产工厂创建实际带 lock_timeout 的全局查询连接，维护连接不参与查询。
            var method = KnowledgeVectorConfiguration.class.getDeclaredMethod("globalVectorFactory",
                    String.class,String.class,int.class,String.class,String.class,int.class,
                    String.class,String.class,String.class,double.class);
            method.setAccessible(true);
            var factory = (GlobalVectorFactory)method.invoke(new KnowledgeVectorConfiguration(),
                    "http://127.0.0.1:18093/v1","bge-small-zh-v1.5-q",512,"budget-new",
                    "pgvector",5432,"agent_vectors",System.getenv("PGUSER"),System.getenv("PGPASSWORD"),0.55);
            index.enableHybrid(metrics -> {
                var engine = spy(new HybridKnowledgeSearch(factory.create(),metrics));
                doAnswer(call -> {
                    var ranked = (HybridKnowledgeSearch.Ranking)call.callRealMethod();
                    ranks.put(call.getArgument(2),ranked);
                    return ranked;
                }).when(engine).searchPublic(anyList(),anyList(),anyString(),eq(30));
                return engine;
            });
        }
        for (int i=0;i<8;i++) clients.add(new LangChain4jReferenceClient("http://mcp-reference:18091/mcp"));
    }

    record Reply(Question q, double ms, String error, List<PublicReferenceSearch.Reference> refs) {}
    record Source(int firstBlock, int rank, boolean delivered, int quotes, int verbatim) {}
    record Score(String id, double ms, String error, String route, int candidates, int eligible,
                 int returned, List<Source> gold, String responseDigest) {}
    record Group(String phase, int slots, int peakWaitersAfterWave, List<Score> rows) {}

    private Reply send(int slot, Question q, CountDownLatch start) throws Exception {
        start.await();
        long t = System.nanoTime();
        try {
            String raw = clients.get(slot).search(q.query(),3);
            double ms = (System.nanoTime()-t)/1e6;
            return new Reply(q,ms,null,List.of(JSON.readValue(raw,PublicReferenceSearch.Reference[].class)));
        } catch (RunFailureException e) {
            return new Reply(q,(System.nanoTime()-t)/1e6,e.code(),List.of());
        }
    }

    private Score score(Reply r, String phase) throws Exception {
        var q = r.q;
        var key = SourcePool.normalize(q.query());
        var saved = frozen.get(q.id());
        if (saved==null ? !expected.containsKey(q.id()) : !saved.query().equals(key))
            throw new IllegalStateException("Question changed");
        String mode = "bm25f";
        List<Hit> hits;
        if (lexical) hits = KnowledgeText.rank(index.candidates(),key,30);
        else {
            for (int i=0; i<500 && !ranks.containsKey(key); i++) Thread.sleep(10);
            var ranking = Objects.requireNonNull(ranks.remove(key),"Missing server result");
            if (!ranking.fallback()) mode = "hybrid";
            hits = ranking.hits();
        }
        if (saved!=null) {
            var actual = SourcePool.snapshot(hits);
            if (compareNewPool && phase.equals("hybrid")) captured.put(q.id(),actual);
            var reference = mode.equals("bm25f") ? saved.bm25f() : saved.hybrid();
            if (!(compareNewPool && mode.equals("hybrid")) && !support && !actual.equals(reference))
                throw new IllegalStateException("Candidate pool changed " + q.id());
        }
        var expanded = inspector.inspect(index,mode,q,hits);
        var selected = expanded.stream().filter(x -> x.rank()>0 && x.rank()<=3)
                .sorted(Comparator.comparingInt(SourcePool.Ranked::rank))
                .map(x -> {
                    var d = inspector.docs.get(x.doc());
                    return new PublicReferenceSearch.Reference(d.title(),d.url(),x.summary());
                }).toList();
        if (r.error == null && !r.refs.equals(selected))
            throw new IllegalStateException("Tool and ranking disagree " + q.id());
        if (support && (phase.endsWith("hybrid") || phase.endsWith("bm25f"))) {
            var evidence=q.evidence().stream().map(e->new SourcePool.Gold(e.doc(),e.text(),e.start(),e.heading())).toList();
            var snapshot=SourcePool.snapshot(hits);
            measured.add(new SourcePool.Row(q.id(),key,evidence,
                    mode.equals("hybrid")?snapshot:List.of(),mode.equals("bm25f")?snapshot:List.of(),
                    Map.of(mode,expanded)));
        }
        List<Source> gold = new ArrayList<>();
        var docs = expected.getOrDefault(q.id(),q.evidence().stream()
                .map(GlobalTokenBudget.Evidence::doc).distinct().toList());
        for (var doc : docs) {
            int block = 1+hits.stream().map(Hit::documentId).toList().indexOf(doc);
            int rank = expanded.stream().filter(d -> d.doc().equals(doc)).mapToInt(SourcePool.Ranked::rank)
                    .findFirst().orElse(0);
            boolean delivered = r.error == null && rank>0 && rank<=3;
            var quotes = q.evidence().stream().filter(e -> doc.equals(e.doc())).toList();
            int verbatim = delivered ? (int)quotes.stream()
                    .filter(e -> r.refs.get(rank-1).summary().contains(e.text())).count() : 0;
            gold.add(new Source(block,rank,delivered,quotes.size(),verbatim));
        }
        var eligible = (int)expanded.stream().filter(SourcePool.Ranked::pass).count();
        return new Score(q.id(),Math.round(r.ms*10)/10.0,r.error,mode,expanded.size(),eligible,r.refs.size(),
                gold,PublicReferenceSearch.sha256(JSON.writeValueAsString(r.refs)));
    }

    private void group(String phase, int slots, List<Question> questions, Connection monitor) throws Exception {
        var rows = new ArrayList<Score>();
        int waiting = 0;
        try (var pool = Executors.newFixedThreadPool(slots)) {
            for (int from=0; from<questions.size(); from+=slots) {
                var gate = new CountDownLatch(1);
                var calls = new ArrayList<Future<Reply>>();
                for (int i=from; i<Math.min(questions.size(),from+slots); i++) {
                    int slot=i-from;
                    var q=questions.get(i);
                    calls.add(pool.submit(()->send(slot,q,gate)));
                }
                gate.countDown();
                var replies = new ArrayList<Reply>();
                for (var f:calls) replies.add(f.get(10,TimeUnit.SECONDS));
                try (var s=monitor.createStatement(); var rs=s.executeQuery(
                        "SELECT count(*) FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'")) {
                    rs.next();
                    waiting = Math.max(waiting,rs.getInt(1));
                }
                for (var reply:replies) rows.add(score(reply,phase));
            }
        }
        groups.add(new Group(phase,slots,waiting,rows));
        System.out.println(phase+" n="+rows.size()+" errors="+rows.stream().filter(r -> r.error!=null).count());
    }

    private static Connection connection() throws Exception {
        return DriverManager.getConnection("jdbc:postgresql://pgvector/agent_vectors?connectTimeout=3&socketTimeout=3",
                System.getenv("PGUSER"),System.getenv("PGPASSWORD"));
    }

    private List<Question> independentSet() throws Exception {
        var seeds = new HashMap<String,String>();
        for (var d:fixture.corpus.documents) seeds.put(d.key(),d.id());
        var questions = new ArrayList<Question>();
        for (var row:JSON.readTree(Files.readString(Path.of(independent)))) {
            String id = row.path("id").asString();
            if (frozen.containsKey(id) || expected.containsKey(id)) throw new IllegalStateException("Repeated id");
            var targets = new LinkedHashSet<String>();
            for (var item:row.path("expected"))
                targets.add(Objects.requireNonNull(seeds.get("seed:"+item.asString()),"Unknown seed "+id));
            expected.put(id,List.copyOf(targets));
            questions.add(new Question(id,"independent","independent","independent","independent",
                    row.path("question").asString(),List.of()));
        }
        if (questions.size()!=36) throw new IllegalStateException("Expected 36 independent questions");
        return questions;
    }

    private void run(String name, String phase) throws Exception {
        var all = fixture.withNegatives();
        compareNewPool = independent!=null && name.equals("after");
        try (var server=new PublicRagServer("0.0.0.0",18094,index);var monitor=connection()) {
            server.start();
            group("warm",1,all.subList(0,3),monitor);
            if (phase.equals("repeat")) {
                // 只复查首轮走 BM25F 的正式混合请求，串行采样，保留首轮文件。
                var allIndependent=support?List.<Question>of():independentSet();
                var first=JSON.readTree(Files.readString(Path.of("/out/"+name+"-hybrid.json")));
                for (var sample:first) {
                    String kind=sample.path("phase").asString();
                    if (kind.equals("warm")) continue;
                    var ids=new LinkedHashSet<String>();
                    for (var row:sample.path("rows")) if (row.path("route").asString().equals("bm25f"))
                        ids.add(row.path("id").asString());
                    if (ids.isEmpty()) continue;
                    var original=switch(kind) {
                        case "independent-hybrid" -> allIndependent;
                        case "development-hybrid" -> development;
                        case "development2-hybrid" -> development2;
                        case "blind-hybrid" -> blind;
                        default -> all;
                    };
                    var set=original.stream().filter(q->ids.contains(q.id())).toList();
                    if (set.size()!=ids.size()) throw new IllegalStateException("Missing previous fallback");
                    group(kind.replace("hybrid","repeat"),1,set,monitor);
                }
                if(groups.size()==1) throw new IllegalStateException("No fallback to check");
                Files.writeString(Path.of("/out/repeat-"+name+".json"),JSON.writeValueAsString(groups),
                        java.nio.file.StandardOpenOption.CREATE_NEW);
                return;
            }
            group("warm",8,all.subList(0,8),monitor);
            if (phase.equals("lock")) {
                var questions = new ArrayList<Question>();
                for(int i=0;i<7;i++) {
                    questions.add(all.get(i*80/7));
                    questions.add(all.get(80+i*60/7));
                }
                questions.add(all.get(140));
                questions.add(all.get(145));
                try(var blocker=connection()) {
                    blocker.setAutoCommit(false);
                    try(var stmt=blocker.createStatement()) {
                        stmt.execute("LOCK TABLE public.global_knowledge_manifests IN ACCESS EXCLUSIVE MODE");
                        group("lock",8,questions,monitor);
                    } finally { blocker.rollback(); }
                }
                group("recovery",8,questions,monitor);
            } else {
                if (support) {
                    group("blind-"+phase,4,blind,monitor);
                    if (name.equals("after")) {
                        group("development-"+phase,4,development,monitor);
                        if(!development2.isEmpty()) group("development2-"+phase,4,development2,monitor);
                        group(phase,4,all,monitor);
                    }
                    Files.writeString(Path.of("/out/"+name+"-"+phase+"-support.json"),
                            JSON.writeValueAsString(new SourcePool.Pool(List.copyOf(inspector.docs.values()),measured)));
                } else {
                    if (independent!=null) group("independent-"+phase,4,independentSet(),monitor);
                    if (independent==null || compareNewPool) group(phase,4,all,monitor);
                }
            }
            if (!captured.isEmpty())
                Files.writeString(Path.of("/out/after-hybrid-hits.json"),JSON.writeValueAsString(captured));
            Files.writeString(Path.of("/out/"+name+"-"+phase+".json"), JSON.writeValueAsString(groups));
        } finally {
            for (var c:clients) c.close();
        }
    }

    public static void main(String[] args) throws Exception {
        if (!Set.of("before","after").contains(args[0]) || !Set.of("hybrid","bm25f","lock","repeat").contains(args[1]))
            throw new IllegalArgumentException();
        new SourceCheck(args[1].equals("bm25f")).run(args[0],args[1]);
    }
}
