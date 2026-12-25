package cn.edu.whu.zhizhida.knowledge;

import cn.edu.whu.zhizhida.interview.api.KnowledgeSnapshot;
import cn.edu.whu.zhizhida.knowledge.api.KnowledgeDocument.Hit;
import io.micrometer.core.instrument.MeterRegistry;
import java.io.IOException;
import java.nio.file.*;
import java.time.Instant;
import java.util.*;
import java.util.concurrent.*;
import java.util.concurrent.atomic.*;
import java.util.function.*;
import java.util.stream.Collectors;
import org.slf4j.LoggerFactory;
import tools.jackson.databind.json.JsonMapper;

/** 全局资料同步与后台索引。只能由部署配置指定根目录，读接口无法触发写入。 */
final class GlobalLibrary implements PublicQueries {
    record Index(
            String fingerprint,
            Function<List<KnowledgeSnapshot>, Set<String>> published,
            BiConsumer<KnowledgeSnapshot, List<Hit>> write,
            Function<MeterRegistry, HybridKnowledgeSearch> engine) {}

    record Task(GlobalLibraryStore.Job job, KnowledgeSnapshot doc, List<Hit> hits) {}

    private record View(
            long revision,
            PublicReferenceSearch search,
            List<Task> tasks,
            Set<String> ready,
            Set<String> failed) {}

    private final GlobalLibraryStore store;
    private final GlobalLibraryScanner scanner;
    private final Path root, control;
    private final Index index;
    private final ScheduledExecutorService workers =
            Executors.newScheduledThreadPool(
                    2, Thread.ofPlatform().daemon().name("global-library-", 0).factory());
    private final AtomicLong indexed = new AtomicLong();
    private volatile View current;
    private volatile Map<String, Object> report = Map.of();
    private volatile String lastFailure = "";
    private volatile String request = "";
    private volatile boolean stopped;
    private long nextScan;
    private long nextCheck;
    private int cursor;

    GlobalLibrary(
            GlobalLibraryStore store,
            GlobalLibraryScanner scanner,
            Path root,
            Path control,
            Index index) {
        this.store = store;
        this.scanner = scanner;
        this.root = root;
        this.control = control;
        this.index = index;
    }

    public void start() {
        workers.scheduleWithFixedDelay(this::tick, 0, 2, TimeUnit.SECONDS);
        if (index != null)
            workers.scheduleWithFixedDelay(
                    () -> {
                        try {
                            drain(0);
                        } catch (RuntimeException e) {
                            failed("index", e);
                        }
                    },
                    1,
                    2,
                    TimeUnit.SECONDS);
    }

    private void failed(String stage, Exception problem) {
        lastFailure = stage + ": " + problem.getClass().getSimpleName();
        LoggerFactory.getLogger(GlobalLibrary.class).warn("Global library {}", lastFailure);
    }

    private void tick() {
        if (stopped) return;
        try {
            Files.createDirectories(control);
            var file = control.resolve("request");
            String command =
                    Files.isRegularFile(file, LinkOption.NOFOLLOW_LINKS) && Files.size(file) < 100
                            ? Files.readString(file).strip()
                            : "";
            if (!command.matches("(scan|sync|retry) [a-f0-9-]{36}")) command = "";
            if (current == null && !command.isEmpty()) {
                Path status = control.resolve("status.json");
                if (Files.isRegularFile(status, LinkOption.NOFOLLOW_LINKS)
                        && Files.size(status) < 65536) {
                    try {
                        var ack =
                                new JsonMapper()
                                        .readTree(Files.readString(status))
                                        .path("request")
                                        .asText();
                        if (command.equals(ack)) request = command;
                    } catch (RuntimeException e) {
                        // 上次回执损坏时保留未确认的幂等命令。
                        failed("status", e);
                    }
                }
            }
            boolean requested = !command.isEmpty() && !command.equals(request);
            long now = System.currentTimeMillis();
            if (current == null || requested || now >= nextScan) {
                boolean dry = requested && command.startsWith("scan ") && current != null;
                if (requested && command.startsWith("retry ")) store.retry();
                lastFailure = "";
                synchronize(dry);
                if (!dry) nextScan = now + 300_000;
                request = command;
            } else if (store.revision() != current.revision || now >= nextCheck) {
                refresh();
            }
        } catch (Exception problem) {
            failed("sync", problem);
        }
        try {
            Path temp = Files.createTempFile(control, "status-", ".tmp");
            try {
                var status = new LinkedHashMap<>(health());
                status.put("request", request);
                status.put("updatedAt", Instant.now().toString());
                Files.writeString(temp, new JsonMapper().writeValueAsString(status));
                Files.move(
                        temp, control.resolve("status.json"), StandardCopyOption.REPLACE_EXISTING);
            } finally {
                Files.deleteIfExists(temp);
            }
        } catch (IOException e) {
            failed("status", e);
        }
    }

    void synchronize(boolean dry) throws IOException {
        long revision = store.revision();
        Map<String, String> known = store.known();
        var scan = scanner.scan(root, known);
        long removed =
                scan.complete()
                        ? known.keySet().stream().filter(k -> !scan.seen().contains(k)).count()
                        : 0;
        int added = (int) scan.changed().stream().filter(s -> !known.containsKey(s.key())).count();
        if (!dry) store.apply(revision, scan);
        int active = store.known().size();
        if (!dry) refresh();
        var stats = new LinkedHashMap<String, Object>();
        stats.put("dryRun", dry);
        stats.put("added", added);
        stats.put("changed", scan.changed().size() - added);
        stats.put("files", scan.seen().stream().filter(k -> k.startsWith("file:")).count());
        stats.put("unchanged", scan.unchanged());
        stats.put("ignored", scan.ignored());
        stats.put("removed", removed);
        stats.put("missing", store.missing());
        stats.put("complete", scan.complete());
        stats.put("duplicates", active - current.search.snapshots().size());
        stats.put("parseFailed", scan.failed());
        stats.put("scannedAt", Instant.now().toString());
        report = Map.copyOf(stats);
    }

    private void refresh() {
        long revision = store.revision();
        View view = current;
        if (view == null || view.revision != revision) {
            var docs = store.documents();
            var search = new PublicReferenceSearch(docs);
            Map<String, List<Hit>> grouped =
                    search.candidates().stream().collect(Collectors.groupingBy(Hit::documentId));
            var tasks = new ArrayList<Task>();
            if (index != null) {
                for (var doc : search.snapshots()) {
                    String key =
                            PublicReferenceSearch.sha256(
                                    doc.id() + "\n" + doc.sha256() + "\n" + index.fingerprint);
                    var job =
                            new GlobalLibraryStore.Job(key, doc.id().substring("global:".length()));
                    tasks.add(new Task(job, doc, grouped.getOrDefault(doc.id(), List.of())));
                }
            }
            View previous = view;
            view =
                    new View(
                            revision,
                            search,
                            List.copyOf(tasks),
                            ConcurrentHashMap.newKeySet(),
                            ConcurrentHashMap.newKeySet());
            current = view;
            if (previous != null) previous.search.close();
        }
        nextCheck = System.currentTimeMillis() + 30000;
        if (index == null) return;
        Set<String> published;
        try {
            published = index.published.apply(view.search.snapshots());
            if (lastFailure.startsWith("pgvector:")) lastFailure = "";
        } catch (RuntimeException e) {
            // 只推迟向量核对。已发布的词项快照和本次目录同步仍然有效。
            failed("pgvector", e);
            return;
        }
        store.reconcile(view.tasks.stream().map(Task::job).toList(), published);
        var states = store.states();
        for (var task : view.tasks) {
            var id = task.doc.id();
            if (published.contains(id)) view.ready.add(id);
            else if (!"READY".equals(states.get(task.job.generation()))) view.ready.remove(id);
            if ("FAILED".equals(states.get(task.job.generation()))) view.failed.add(id);
            else view.failed.remove(id);
        }
        if (!view.ready.isEmpty()) view.search.enableHybrid(index.engine);
    }

    // 每次仅领取一个文档，耗时的推理在事务和行锁之外执行。
    void drain(int limit) {
        View view = current;
        if (view == null || index == null || view.tasks.isEmpty()) return;
        int n = view.tasks.size();
        for (int i = 0; i < n && !stopped && current == view; i++) {
            if (limit > 0 && view.ready.size() >= limit) break;
            var task = view.tasks.get(Math.floorMod(cursor++, n));
            String id = task.doc.id();
            if (view.ready.contains(id) || view.failed.contains(id)) continue;
            var lease = store.claim(task.job.generation());
            if (lease.isEmpty()) continue;
            try {
                index.write.accept(task.doc, task.hits);
            } catch (RuntimeException e) {
                store.finish(lease.get(), false);
                failed("embedding", e);
                continue;
            }
            if (store.finish(lease.get(), true)) {
                indexed.addAndGet(task.hits.size());
                view.ready.add(id);
                view.search.enableHybrid(index.engine);
            }
        }
    }

    public PublicReferenceSearch.Result search(String query, int topK) {
        View view = current;
        if (view == null) throw new IllegalStateException("Global library warming up");
        return view.search.search(query, topK);
    }

    public Map<String, Object> health() {
        var status = new LinkedHashMap<>(report);
        var view = current;
        if (view == null) {
            status.put("mode", "starting");
        } else {
            status.putAll(view.search.health());
            status.put("ready", view.ready.size());
            status.put("failed", view.failed.size());
            status.put("pending", view.tasks.size() - view.ready.size() - view.failed.size());
            status.put("revision", view.revision);
        }
        status.put("lastFailure", lastFailure);
        status.put("embeddings", indexed.get());
        status.put("vectorsEnabled", index != null);
        return status;
    }

    public void close() {
        stopped = true;
        workers.shutdownNow();
        if (current != null) current.search.close();
    }
}
