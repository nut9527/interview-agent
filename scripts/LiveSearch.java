package cn.edu.whu.zhizhida.knowledge;

import static cn.edu.whu.zhizhida.knowledge.GlobalBudgetCorpus.JSON;
import static org.mockito.Mockito.*;

import cn.edu.whu.zhizhida.ai.KnowledgeVectorConfiguration;
import cn.edu.whu.zhizhida.ai.LangChain4jReferenceClient;
import cn.edu.whu.zhizhida.common.execution.RunFailureException;
import cn.edu.whu.zhizhida.knowledge.GlobalTokenBudget.Question;
import io.micrometer.core.instrument.MeterRegistry;
import java.nio.file.Files;
import java.nio.file.Path;
import java.sql.Connection;
import java.text.Normalizer;
import java.util.*;
import java.util.concurrent.*;
import org.postgresql.ds.PGSimpleDataSource;

/** 仅在临时全库容器内执行。导出题号、排名、计数与耗时，不导出查询、资料或引文。 */
public final class LiveSearch {
    private final GlobalTokenBudget fixture = new GlobalTokenBudget("new");
    private final PublicReferenceSearch index = new PublicReferenceSearch(fixture.corpus.documents);
    private final PublicReferenceSearch lexical = new PublicReferenceSearch(fixture.corpus.documents);
    private final Map<String,String> urls = new HashMap<>();
    private final Map<String,HybridKnowledgeSearch.Ranking> ranks = new ConcurrentHashMap<>();
    private final List<LangChain4jReferenceClient> clients = new ArrayList<>();
    private final List<Object> groups = new ArrayList<>();
    private final PGSimpleDataSource data = new PGSimpleDataSource();
    private MeterRegistry registry;

    LiveSearch(boolean bounded) throws Exception {
        fixture.corpus.requireComplete();
        for (var d : fixture.corpus.documents)
            urls.put(d.id(), d.meta().url() == null ? "/knowledge?reference=global-" + d.hash() : d.meta().url());
        data.setServerNames(new String[]{"pgvector"});
        data.setDatabaseName("agent_vectors");
        data.setUser(System.getenv("PGUSER"));
        data.setPassword(System.getenv("PGPASSWORD"));
        data.setConnectTimeout(3);
        data.setSocketTimeout(3);
        if (bounded) data.setOptions("-c lock_timeout=500ms");
        var vectors = KnowledgeVectorConfiguration.globalEmbeddings("http://127.0.0.1:18093/v1",
                "bge-small-zh-v1.5-q","budget-new",512,data,0.55).create();
        index.enableHybrid(metrics -> {
            registry = metrics;
            var engine = spy(new HybridKnowledgeSearch(vectors, metrics));
            doAnswer(call -> {
                var ranked = (HybridKnowledgeSearch.Ranking) call.callRealMethod();
                ranks.put(call.getArgument(2), ranked);
                return ranked;
            }).when(engine).searchPublic(anyList(), anyList(), anyString(), eq(30));
            return engine;
        });
        for (int i=0;i<8;i++) clients.add(new LangChain4jReferenceClient("http://mcp-reference:18091/mcp"));
    }

    private record Reply(Question q, double ms, String error, List<PublicReferenceSearch.Reference> refs) {}
    private record Score(String id, double ms, String error, String route, int sources, int at30,
                         int delivered, int dropped, int returned, int quotes, int verbatim) {}

    private Reply call(int slot, Question q, CountDownLatch gate) throws Exception {
        gate.await();
        long start = System.nanoTime();
        try {
            String json = clients.get(slot).search(q.query(), 3);
            double ms = (System.nanoTime()-start)/1e6;
            return new Reply(q, ms, null, List.of(JSON.readValue(json, PublicReferenceSearch.Reference[].class)));
        } catch (RunFailureException failure) {
            return new Reply(q, (System.nanoTime()-start)/1e6, failure.code(), List.of());
        }
    }

    private Score score(Reply reply) throws Exception {
        var q = reply.q;
        String key = Normalizer.normalize(q.query(), Normalizer.Form.NFKC).strip();
        // 即使工具已超时，也核对后端迟到结果，避免污染下一波同题计数。
        for (int i=0; i<500 && !ranks.containsKey(key); i++) Thread.sleep(10);
        var ranking = Objects.requireNonNull(ranks.remove(key), "Missing server ranking");
        if (ranking.fallback() && reply.error == null && !reply.refs.equals(lexical.search(key,3).references()))
            throw new IllegalStateException("Lexical fallback changed");
        if (reply.refs.size() > 3) throw new IllegalStateException("Invalid depth");
        var gold = new LinkedHashSet<String>();
        var before = new HashSet<String>();
        var delivered = new HashSet<String>();
        int verbatim = 0;
        for (var e : q.evidence()) {
            gold.add(e.doc());
            if (ranking.hits().stream().anyMatch(h -> h.documentId().equals(e.doc()))) before.add(e.doc());
            for (var ref : reply.refs) if (ref.url().equals(urls.get(e.doc()))) {
                delivered.add(e.doc());
                if (ref.summary().contains(e.text())) verbatim++;
                break;
            }
        }
        if (!before.containsAll(delivered)) throw new IllegalStateException("Unexpected source");
        return new Score(q.id(), Math.round(reply.ms*10)/10.0, reply.error,
                ranking.fallback()?"bm25f":"hybrid", gold.size(), before.size(), delivered.size(),
                reply.error == null ? before.size()-delivered.size() : 0, reply.refs.size(),q.evidence().size(),verbatim);
    }

    private long counter(String reason) {
        var value = registry.find("knowledge.retrieval.public.fallback").tag("reason",reason).counter();
        return value==null ? 0L : (long)value.count();
    }

    private int blocked(Connection monitor) throws Exception {
        try (var stmt=monitor.createStatement(); var rows=stmt.executeQuery(
                "SELECT count(*) FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'")) {
            rows.next();
            return rows.getInt(1);
        }
    }

    private void group(String phase, int parallelism, List<Question> questions, Connection monitor) throws Exception {
        long busy=counter("busy"), deadline=counter("deadline");
        var scores = new ArrayList<Score>();
        var waiting = new ArrayList<Integer>();
        try (var pool = Executors.newFixedThreadPool(parallelism)) {
            for(int from=0;from<questions.size();from+=parallelism) {
                var gate = new CountDownLatch(1);
                var calls = new ArrayList<Future<Reply>>();
                for(int i=from;i<Math.min(from+parallelism,questions.size());i++) {
                    int slot=i-from;
                    var q=questions.get(i);
                    calls.add(pool.submit(()->call(slot,q,gate)));
                }
                gate.countDown();
                var replies=new ArrayList<Reply>();
                for(var f:calls) replies.add(f.get(10,TimeUnit.SECONDS));
                waiting.add(blocked(monitor));
                for (var reply : replies) scores.add(score(reply));
            }
        }
        groups.add(Map.of("phase",phase,"slots",parallelism,"afterWaveWaiting",waiting,
                "busy",counter("busy")-busy,"deadline",counter("deadline")-deadline,"rows",scores));
        System.out.println(phase+" slots="+parallelism+" n="+scores.size()+" waiting="+Collections.max(waiting));
    }

    private void run(String profile) throws Exception {
        var all=fixture.withNegatives();
        var selected = new ArrayList<Question>();
        for(int i=0;i<7;i++) {
            selected.add(all.get(i*80/7));
            selected.add(all.get(80+i*60/7));
        }
        selected.add(all.get(140));
        selected.add(all.get(145));
        try(var server=new PublicRagServer("0.0.0.0",18094,index);
            var monitor=data.getConnection(); var blocker=data.getConnection()) {
            server.start();
            group("warm",1,selected.subList(0,4),monitor);
            group("warm",8,selected.subList(0,8),monitor);
            for(int slots : List.of(1,4,8)) group("normal",slots,selected,monitor);
            blocker.setAutoCommit(false);
            try (var stmt=blocker.createStatement()) {
                stmt.execute("LOCK TABLE public.global_knowledge_manifests IN ACCESS EXCLUSIVE MODE");
                for(int slots : List.of(1,4,8)) group("locked",slots,selected,monitor);
            } finally { blocker.rollback(); }
            for(int slots : List.of(8,4,1)) group("recovery",slots,selected,monitor);
            if (profile.equals("default")) group("sources",4,all,monitor);
            if (blocked(monitor)!=0) throw new IllegalStateException("Unreleased lock");
            Files.writeString(Path.of("/out/"+profile+".json"),JSON.writeValueAsString(groups));
        } finally {
            lexical.close();
            for(var client:clients) client.close();
        }
    }

    public static void main(String[] args) throws Exception {
        if (!Set.of("default","lock500").contains(args[0])) throw new IllegalArgumentException();
        new LiveSearch(args[0].equals("lock500")).run(args[0]);
    }
}
