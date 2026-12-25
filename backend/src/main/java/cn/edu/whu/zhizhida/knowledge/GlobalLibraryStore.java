package cn.edu.whu.zhizhida.knowledge;

import cn.edu.whu.zhizhida.knowledge.api.KnowledgeImport;
import java.util.*;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.support.TransactionTemplate;
import tools.jackson.databind.json.JsonMapper;

/** 只访问全局表。路径标记、内容指纹和模型代际分别负责增量导入、去重和重建。 */
final class GlobalLibraryStore {
    record Meta(
            String title,
            String topic,
            String origin,
            String url,
            String summary,
            List<String> terms) {}

    record Doc(String key, String hash, Meta meta, String content) {
        String id() {
            return "global:" + hash;
        }
    }

    record Job(String generation, String hash) {}

    record Lease(String generation, String token) {}

    private final JdbcTemplate db;
    private final TransactionTemplate tx;
    private final JsonMapper json = new JsonMapper();
    private static final String CURRENT =
            """
        FROM global_knowledge_sources s JOIN global_knowledge_versions v
          ON s.source_key=v.source_key AND s.version_no=v.version_no
        """;
    private static final String ACTIVE =
            """
        SELECT * FROM (
          SELECT s.source_key,v.content_hash,v.metadata_json,
            ROW_NUMBER() OVER (PARTITION BY v.content_hash ORDER BY s.source_key DESC) AS priority
        """
                    + CURRENT
                    + """
          WHERE s.missing=FALSE
        ) a WHERE a.priority=1
        """;

    GlobalLibraryStore(JdbcTemplate db, TransactionTemplate tx) {
        this.db = db;
        this.tx = tx;
    }

    long revision() {
        return db.queryForObject(
                "SELECT revision FROM global_knowledge_state WHERE singleton=1", Long.class);
    }

    Map<String, String> known() {
        var known = new HashMap<String, String>();
        db.query(
                "SELECT s.source_key,v.raw_hash " + CURRENT + " WHERE s.missing=FALSE",
                r -> {
                    known.put(r.getString(1), r.getString(2));
                });
        return known;
    }

    void apply(long expected, GlobalLibraryScanner.Scan scan) {
        tx.executeWithoutResult(
                status -> {
                    long revision =
                            db.queryForObject(
                                    "SELECT revision FROM global_knowledge_state WHERE singleton=1 FOR UPDATE",
                                    Long.class);
                    if (revision != expected)
                        throw new IllegalStateException("Concurrent global library sync");
                    var previous = new HashMap<String, Integer>();
                    db.query(
                            "SELECT source_key, version_no FROM global_knowledge_sources",
                            r -> {
                                previous.put(r.getString(1), r.getInt(2));
                            });
                    int updates = 0;
                    for (var item : scan.changed()) {
                        String key = item.key();
                        int version = previous.getOrDefault(key, 0) + 1;
                        db.update(
                                """
                    INSERT INTO global_knowledge_documents(content_hash,body) VALUES (?,?)
                    ON DUPLICATE KEY UPDATE content_hash=content_hash
                    """,
                                item.contentHash(),
                                item.content());
                        var meta =
                                new Meta(
                                        item.title(),
                                        item.topic(),
                                        item.origin(),
                                        item.url(),
                                        item.summary(),
                                        item.terms());
                        db.update(
                                """
                    INSERT INTO global_knowledge_versions(source_key,version_no,raw_hash,content_hash,metadata_json)
                    VALUES (?,?,?,?,?)
                    """,
                                key,
                                version,
                                item.rawHash(),
                                item.contentHash(),
                                json.writeValueAsString(meta));
                        db.update(
                                """
                    INSERT INTO global_knowledge_sources(source_key,version_no) VALUES (?,?)
                    ON DUPLICATE KEY UPDATE version_no=?,missing=FALSE
                    """,
                                key,
                                version,
                                version);
                        updates++;
                    }
                    for (var key : previous.keySet()) {
                        if (!scan.seen().contains(key)
                                && (scan.complete() || key.startsWith("seed:")))
                            updates +=
                                    db.update(
                                            "UPDATE global_knowledge_sources SET missing=TRUE WHERE source_key=? AND missing=FALSE",
                                            key);
                    }
                    if (updates > 0)
                        db.update(
                                "UPDATE global_knowledge_state SET revision=revision+1 WHERE singleton=1");
                });
    }

    List<Doc> documents() {
        return db.query(
                "SELECT a.source_key,a.content_hash,a.metadata_json,d.body FROM ("
                        + ACTIVE
                        + ") a JOIN global_knowledge_documents d ON d.content_hash=a.content_hash ORDER BY a.source_key DESC",
                (r, n) ->
                        new Doc(
                                r.getString(1),
                                r.getString(2),
                                json.readValue(r.getString(3), Meta.class),
                                r.getString(4)));
    }

    List<ReferenceLibrary.Summary> localList() {
        return db.query(
                ACTIVE + " AND a.source_key LIKE 'file:%' ORDER BY a.source_key",
                (r, n) -> {
                    var m = json.readValue(r.getString("metadata_json"), Meta.class);
                    return new ReferenceLibrary.Summary(
                            "global-" + r.getString("content_hash"),
                            m.title(),
                            m.topic(),
                            m.origin(),
                            "本地全局资料");
                });
    }

    Optional<KnowledgeImport> preview(String hash) {
        return db
                .query(
                        "SELECT a.metadata_json,d.body FROM ("
                                + ACTIVE
                                + ") a JOIN global_knowledge_documents d ON d.content_hash=a.content_hash WHERE a.content_hash=?",
                        (r, n) -> {
                            var m = json.readValue(r.getString(1), Meta.class);
                            return new KnowledgeImport(
                                    m.title(), m.origin(), r.getString(2), List.of());
                        },
                        hash)
                .stream()
                .findFirst();
    }

    int missing() {
        return db.queryForObject(
                "SELECT COUNT(*) FROM global_knowledge_sources WHERE missing=TRUE", Integer.class);
    }

    // PG 发布后进程可能在 MySQL 确认前退出。重启先对账，再向队列补充缺失的任务。
    void reconcile(List<Job> jobs, Set<String> published) {
        db.batchUpdate(
                """
           INSERT INTO global_knowledge_index_jobs(generation,content_hash,state) VALUES (?,?,?)
           ON DUPLICATE KEY UPDATE state=CASE
             WHEN state='RUNNING' AND available_at>CURRENT_TIMESTAMP(6) THEN state
             WHEN ?='READY' THEN 'READY'
             WHEN state='READY' THEN 'PENDING'
             ELSE state END
           """,
                jobs,
                100,
                (ps, j) -> {
                    String state = published.contains("global:" + j.hash()) ? "READY" : "PENDING";
                    ps.setString(1, j.generation());
                    ps.setString(2, j.hash());
                    ps.setString(3, state);
                    ps.setString(4, state);
                });
    }

    Map<String, String> states() {
        var result = new HashMap<String, String>();
        db.query(
                "SELECT generation,state FROM global_knowledge_index_jobs",
                r -> {
                    result.put(r.getString(1), r.getString(2));
                });
        return result;
    }

    Optional<Lease> claim(String generation) {
        String token = UUID.randomUUID().toString();
        int count =
                db.update(
                        """
            UPDATE global_knowledge_index_jobs SET state='RUNNING', attempts=attempts+1,lease_id=?,
             available_at=TIMESTAMPADD(SECOND,240,CURRENT_TIMESTAMP(6))
             WHERE generation=? AND state IN ('PENDING','RUNNING') AND available_at<=CURRENT_TIMESTAMP(6)
            """,
                        token,
                        generation);
        return count == 1 ? Optional.of(new Lease(generation, token)) : Optional.empty();
    }

    boolean finish(Lease lease, boolean ok) {
        return db.update(
                        """
            UPDATE global_knowledge_index_jobs SET
                state=IF(?,'READY',IF(attempts>=5,'FAILED','PENDING')),
                lease_id=NULL, available_at=IF(?,CURRENT_TIMESTAMP(6),TIMESTAMPADD(SECOND,30,CURRENT_TIMESTAMP(6))),
                attempts=IF(?,0,attempts)
            WHERE generation=? AND state='RUNNING' AND lease_id=? AND available_at>CURRENT_TIMESTAMP(6)
            """,
                        ok,
                        ok,
                        ok,
                        lease.generation(),
                        lease.token())
                == 1;
    }

    void retry() {
        db.update(
                """
            UPDATE global_knowledge_index_jobs SET state='PENDING',attempts=0,available_at=CURRENT_TIMESTAMP(6)
            WHERE state='FAILED'
            """);
    }
}
