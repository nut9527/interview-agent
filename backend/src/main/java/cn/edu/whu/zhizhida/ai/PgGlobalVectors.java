package cn.edu.whu.zhizhida.ai;

import cn.edu.whu.zhizhida.ai.api.GlobalVectors;
import dev.langchain4j.data.embedding.Embedding;
import dev.langchain4j.data.segment.TextSegment;
import dev.langchain4j.model.embedding.EmbeddingModel;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.sql.Connection;
import java.sql.SQLException;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.HashSet;
import java.util.HexFormat;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import javax.sql.DataSource;

/** 只访问全局派生表。每批向量独立提交，清单完成后才可检索。调用方持有该代际的任务租约。 通过一个数组参数传递所有授权代际，查询次数与目录文档数无关。 */
public final class PgGlobalVectors implements GlobalVectors {
    private static final int BATCH = 16;
    private static final String COMPLETE =
            """
            SELECT m.generation FROM public.global_knowledge_manifests m
             WHERE m.generation = ANY(?) AND m.published
               AND m.chunk_count = (SELECT count(*) FROM public.global_knowledge_vectors v
                                    WHERE v.generation = m.generation)
            """;

    private final EmbeddingModel queryModel;
    private final EmbeddingModel indexModel;
    private final DataSource data;
    private final DataSource searchData;
    private final String fingerprint;
    private final int dimension;
    private final double minScore;

    public PgGlobalVectors(
            EmbeddingModel model,
            DataSource data,
            String embeddingVersion,
            int dimension,
            double minScore) {
        this(model, model, data, data, embeddingVersion, dimension, minScore);
    }

    PgGlobalVectors(
            EmbeddingModel queryModel,
            EmbeddingModel indexModel,
            DataSource data,
            DataSource searchData,
            String embeddingVersion,
            int dimension,
            double minScore) {
        this.queryModel = Objects.requireNonNull(queryModel);
        this.indexModel = Objects.requireNonNull(indexModel);
        this.data = Objects.requireNonNull(data);
        this.searchData = Objects.requireNonNull(searchData);
        if (embeddingVersion == null
                || embeddingVersion.isBlank()
                || dimension < 1
                || dimension > 4096
                || !Double.isFinite(minScore)
                || minScore < 0
                || minScore > 1) {
            throw new IllegalArgumentException("Invalid global embedding profile");
        }
        this.dimension = dimension;
        this.minScore = minScore;
        this.fingerprint = "global-heading-body-v1:" + embeddingVersion + ":" + dimension;
    }

    @Override
    public String fingerprint() {
        return fingerprint;
    }

    @Override
    public String retrievalFingerprint() {
        return fingerprint + ":min-score=" + minScore;
    }

    private static MessageDigest digest() {
        try {
            return MessageDigest.getInstance("SHA-256");
        } catch (NoSuchAlgorithmException ex) {
            throw new IllegalStateException(ex);
        }
    }

    private static void append(MessageDigest digest, String value) {
        if (value == null || value.isBlank() || value.indexOf('\0') >= 0) {
            throw new IllegalArgumentException("Invalid global index field");
        }
        digest.update(value.getBytes(StandardCharsets.UTF_8));
        digest.update((byte) 0);
    }

    private static String generation(Scope scope, String profile) {
        if (scope == null
                || scope.documentId() == null
                || !scope.documentId().startsWith("global:")
                || scope.documentId().length() <= "global:".length()
                || scope.version() <= 0) {
            throw new IllegalArgumentException("Expected global document scope");
        }
        var digest = digest();
        append(digest, scope.documentId());
        append(digest, Integer.toString(scope.version()));
        append(digest, scope.contentSha256());
        append(digest, profile);
        return HexFormat.of().formatHex(digest.digest());
    }

    private Map<String, Scope> allowed(List<Scope> scopes) {
        var result = new HashMap<String, Scope>();
        for (var scope : scopes) result.put(generation(scope, fingerprint), scope);
        return result;
    }

    @Override
    public Set<String> published(List<Scope> scopes) {
        if (scopes.isEmpty()) return Set.of();
        var generations = allowed(scopes);
        var result = new HashSet<String>();
        try (var db = data.getConnection();
                var query = db.prepareStatement(COMPLETE)) {
            query.setArray(1, db.createArrayOf("text", generations.keySet().toArray()));
            try (var rows = query.executeQuery()) {
                while (rows.next()) result.add(generations.get(rows.getString(1)).documentId());
            }
            return Set.copyOf(result);
        } catch (SQLException ex) {
            throw new IllegalStateException("Cannot read global index manifests", ex);
        }
    }

    private static String fragmentsDigest(List<Fragment> fragments) {
        if (fragments.isEmpty()) throw new IllegalArgumentException("Empty global document");
        var digest = digest();
        var ids = new HashSet<String>();
        for (var f : fragments) {
            append(digest, f.chunkId());
            append(digest, f.text());
            if (f.text().length() > 4000 || !ids.add(f.chunkId())) {
                throw new IllegalArgumentException("Invalid global fragments");
            }
        }
        return HexFormat.of().formatHex(digest.digest());
    }

    @Override
    public void index(Scope scope, List<Fragment> fragments) {
        String key = generation(scope, fingerprint);
        String hash = fragmentsDigest(fragments);
        try (var db = data.getConnection()) {
            // 独立 PG 连接只在单批写入时持有事务，调用模型时不占用数据库锁。
            db.setAutoCommit(true);
            try (var insert =
                    db.prepareStatement(
                            """
                    INSERT INTO public.global_knowledge_manifests
                        (generation, document_id, document_version, content_sha256,
                         fingerprint, fragments_sha256, chunk_count)
                    VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (generation) DO NOTHING
                    """)) {
                insert.setString(1, key);
                insert.setString(2, scope.documentId());
                insert.setInt(3, scope.version());
                insert.setString(4, scope.contentSha256());
                insert.setString(5, fingerprint);
                insert.setString(6, hash);
                insert.setInt(7, fragments.size());
                insert.executeUpdate();
            }
            var existing = new HashSet<String>();
            try (var check =
                    db.prepareStatement(
                            """
                    SELECT fragments_sha256, chunk_id FROM public.global_knowledge_manifests
                    LEFT JOIN public.global_knowledge_vectors USING (generation)
                    WHERE generation = ?
                    """)) {
                check.setString(1, key);
                try (var rows = check.executeQuery()) {
                    while (rows.next()) {
                        if (!hash.equals(rows.getString(1))) {
                            throw new IllegalStateException("Global generation contents changed");
                        }
                        if (rows.getString(2) != null) existing.add(rows.getString(2));
                    }
                }
            }
            var missing = fragments.stream().filter(f -> !existing.contains(f.chunkId())).toList();
            for (int i = 0; i < missing.size(); i += BATCH) {
                interrupted();
                writeBatch(db, key, missing.subList(i, Math.min(i + BATCH, missing.size())));
            }
            interrupted();
            try (var publish =
                    db.prepareStatement(
                            """
                    UPDATE public.global_knowledge_manifests SET published = TRUE
                    WHERE generation = ? AND fragments_sha256 = ? AND chunk_count = (
                       SELECT count(*) FROM public.global_knowledge_vectors WHERE generation = ?)
                    """)) {
                publish.setString(1, key);
                publish.setString(2, hash);
                publish.setString(3, key);
                if (publish.executeUpdate() != 1)
                    throw new IllegalStateException("Incomplete global generation");
            }
        } catch (SQLException ex) {
            throw new IllegalStateException("Global index write failed", ex);
        }
    }

    private static void interrupted() {
        if (Thread.currentThread().isInterrupted()) {
            throw new IllegalStateException("Global index attempt interrupted");
        }
    }

    private void writeBatch(Connection db, String key, List<Fragment> fragments)
            throws SQLException {
        var texts = fragments.stream().map(f -> TextSegment.from(f.text())).toList();
        var embeddings = indexModel.embedAll(texts).content();
        if (embeddings.size() != texts.size())
            throw new IllegalStateException("Incomplete embedding batch");
        interrupted();
        try (var insert =
                db.prepareStatement(
                        """
                INSERT INTO public.global_knowledge_vectors (generation, chunk_id, embedding)
                VALUES (?, ?, ?::vector) ON CONFLICT (generation, chunk_id) DO NOTHING
                """)) {
            for (int i = 0; i < embeddings.size(); i++) {
                insert.setString(1, key);
                insert.setString(2, fragments.get(i).chunkId());
                insert.setString(3, vector(embeddings.get(i)));
                insert.addBatch();
            }
            insert.executeBatch();
        }
    }

    private String vector(Embedding embedding) {
        float[] values = embedding.vector();
        if (values.length != dimension)
            throw new IllegalArgumentException("Embedding dimension mismatch");
        boolean nonzero = false;
        for (float value : values) {
            if (!Float.isFinite(value)) throw new IllegalArgumentException("Invalid embedding");
            if (value != 0) nonzero = true;
        }
        if (!nonzero) throw new IllegalArgumentException("Zero embedding");
        return Arrays.toString(values);
    }

    @Override
    public List<Match> search(List<Scope> scopes, String query, int limit) {
        if (scopes.isEmpty()) return List.of();
        if (query == null || query.isBlank() || query.length() > 500 || limit < 1 || limit > 100)
            throw new IllegalArgumentException("Invalid global vector query");
        var generations = allowed(scopes);
        String embedding = vector(queryModel.embed(query).content());
        // pgvector 的 <=> 为余弦距离。LangChain4j 相关度 = 1 - 距离 / 2。
        String sql =
                "WITH ready AS MATERIALIZED ("
                        + COMPLETE
                        + """
                ), matches AS (
                    SELECT generation, chunk_id, embedding <=> ?::vector AS distance
                      FROM public.global_knowledge_vectors JOIN ready USING (generation)
                )
                SELECT generation, chunk_id FROM matches WHERE distance <= ?
                 ORDER BY distance, chunk_id, generation LIMIT ?
                """;
        try (var db = searchData.getConnection();
                var statement = db.prepareStatement(sql)) {
            statement.setArray(1, db.createArrayOf("text", generations.keySet().toArray()));
            statement.setString(2, embedding);
            statement.setDouble(3, 2 * (1 - minScore));
            statement.setInt(4, limit);
            var result = new ArrayList<Match>();
            try (var rows = statement.executeQuery()) {
                while (rows.next()) {
                    result.add(new Match(generations.get(rows.getString(1)), rows.getString(2)));
                }
            }
            return List.copyOf(result);
        } catch (SQLException ex) {
            throw new IllegalStateException("Global vector search failed", ex);
        }
    }

    @Override
    public void remove(Scope scope, String indexFingerprint) {
        String key = generation(scope, indexFingerprint);
        try (var db = data.getConnection();
                var delete =
                        db.prepareStatement(
                                "DELETE FROM public.global_knowledge_manifests WHERE generation = ?")) {
            delete.setString(1, key);
            delete.executeUpdate();
        } catch (SQLException ex) {
            throw new IllegalStateException("Global index removal failed", ex);
        }
    }
}
