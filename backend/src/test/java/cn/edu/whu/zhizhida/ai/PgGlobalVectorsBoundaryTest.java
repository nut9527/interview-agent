package cn.edu.whu.zhizhida.ai;

import static org.assertj.core.api.Assertions.*;
import static org.mockito.Mockito.*;

import cn.edu.whu.zhizhida.ai.api.KnowledgeVectors.Fragment;
import cn.edu.whu.zhizhida.ai.api.KnowledgeVectors.Match;
import cn.edu.whu.zhizhida.ai.api.KnowledgeVectors.Scope;
import dev.langchain4j.data.embedding.Embedding;
import dev.langchain4j.model.embedding.EmbeddingModel;
import dev.langchain4j.model.output.Response;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.util.List;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import javax.sql.DataSource;
import org.junit.jupiter.api.Test;

class PgGlobalVectorsBoundaryTest {
    private final DataSource db = mock(DataSource.class);
    private final EmbeddingModel model = mock(EmbeddingModel.class);
    private final PgGlobalVectors vectors = new PgGlobalVectors(model, db, "local", 2, 0.75);
    private final Scope allowed = new Scope("global:sample", 1, "hash");

    @Test
    void invalidProfilesAndScopesNeverReachTheDatabaseOrModel() {
        for (String version : new String[] {null, " "})
            assertThatIllegalArgumentException()
                    .isThrownBy(() -> new PgGlobalVectors(model, db, version, 2, 0));
        for (int n : new int[] {0, 4097})
            assertThatIllegalArgumentException()
                    .isThrownBy(() -> new PgGlobalVectors(model, db, "test", n, 0));
        for (double score : new double[] {Double.NaN, -0.1, 1.1})
            assertThatIllegalArgumentException()
                    .isThrownBy(() -> new PgGlobalVectors(model, db, "test", 2, score));
        for (Scope invalid :
                new Scope[] {
                    null,
                    new Scope(null, 1, "hash"),
                    new Scope("global:", 1, "hash"),
                    new Scope("global:a", 0, "hash"),
                    new Scope("private:a", 1, "hash"),
                    new Scope("global:a", 1, null),
                    new Scope("global:a", 1, " "),
                    new Scope("global:a", 1, "x\0y")
                })
            assertThatIllegalArgumentException()
                    .isThrownBy(() -> vectors.remove(invalid, vectors.fingerprint()));
        for (String invalid : new String[] {null, " ", "a".repeat(501)})
            assertThatIllegalArgumentException()
                    .isThrownBy(() -> vectors.search(List.of(allowed), invalid, 3));
        for (int limit : new int[] {0, 101})
            assertThatIllegalArgumentException()
                    .isThrownBy(() -> vectors.search(List.of(allowed), "query", limit));
        assertThat(vectors.published(List.of())).isEmpty();
        verifyNoInteractions(db, model);
    }

    @Test
    void badQueryVectorsAreRejectedBeforeOpeningAConnection() {
        for (float[] invalid : new float[][] {{1}, {0, 0}, {1, Float.NaN}}) {
            when(model.embed("query")).thenReturn(Response.from(Embedding.from(invalid)));
            assertThatIllegalArgumentException()
                    .isThrownBy(() -> vectors.search(List.of(allowed), "query", 1));
        }
        verifyNoInteractions(db);
    }

    @Test
    void onlyAllowedCompleteGenerationsAreBoundAndScoresUseCosineDistance() throws Exception {
        var connection = mock(Connection.class);
        var query = mock(PreparedStatement.class);
        var rows = mock(ResultSet.class);
        when(db.getConnection()).thenReturn(connection);
        when(connection.prepareStatement(contains("m.published"))).thenReturn(query);
        var key = new AtomicReference<String>();
        var array = mock(java.sql.Array.class);
        when(connection.createArrayOf(eq("text"), any(Object[].class)))
                .thenAnswer(
                        call -> {
                            Object[] ids = call.getArgument(1);
                            assertThat(ids).hasSize(1);
                            key.set((String) ids[0]);
                            return array;
                        });
        when(query.executeQuery()).thenReturn(rows);
        when(rows.next()).thenReturn(true, false, true, false, true, false);
        when(rows.getString(1)).thenAnswer(call -> key.get());
        when(rows.getString(2)).thenReturn("c1");
        when(model.embed("query")).thenReturn(Response.from(Embedding.from(new float[] {0, 1})));
        assertThat(vectors.published(List.of(allowed, allowed)))
                .containsExactly(allowed.documentId());
        String first = key.get();
        assertThat(vectors.search(List.of(allowed), "query", 3))
                .containsExactly(new Match(allowed, "c1"));
        assertThat(key.get()).isEqualTo(first);
        verify(query).setDouble(3, 0.5);
        verify(query).setInt(4, 3);
        verify(query).setString(2, "[0.0, 1.0]");
        vectors.published(List.of(new Scope(allowed.documentId(), 2, "hash")));
        assertThat(key.get()).isNotEqualTo(first);
        verify(query, times(3)).setArray(1, array);
    }

    @Test
    void resumeEmbedsOnlyTheMissingFragmentAndRejectsConflictsOrPartialPublication()
            throws Exception {
        var connection = mock(Connection.class);
        var manifest = mock(PreparedStatement.class);
        var check = mock(PreparedStatement.class);
        var insert = mock(PreparedStatement.class);
        var publish = mock(PreparedStatement.class);
        when(db.getConnection()).thenReturn(connection);
        when(connection.prepareStatement(
                        startsWith("INSERT INTO public.global_knowledge_manifests")))
                .thenReturn(manifest);
        when(connection.prepareStatement(startsWith("SELECT fragments_sha256"))).thenReturn(check);
        when(connection.prepareStatement(startsWith("INSERT INTO public.global_knowledge_vectors")))
                .thenReturn(insert);
        when(connection.prepareStatement(startsWith("UPDATE public.global_knowledge_manifests")))
                .thenReturn(publish);
        var digest = new AtomicReference<String>();
        doAnswer(
                        call -> {
                            digest.set(call.getArgument(1));
                            return null;
                        })
                .when(manifest)
                .setString(eq(6), anyString());
        var partial = manifestRows(digest, "c1");
        var complete = manifestRows(digest, "c1", "c2");
        var empty = manifestRows(digest, (String) null);
        var conflict = manifestRows(new AtomicReference<>("changed"), "c1");
        when(check.executeQuery()).thenReturn(partial, complete, empty, conflict);
        when(publish.executeUpdate()).thenReturn(1, 0);
        when(model.embedAll(anyList()))
                .thenReturn(Response.from(List.of(Embedding.from(new float[] {1, 0}))))
                .thenReturn(Response.from(List.of()));
        var fragments = List.of(new Fragment("c1", "old"), new Fragment("c2", "new"));
        vectors.index(allowed, fragments);
        verify(insert).setString(2, "c2");
        verify(insert).executeBatch();
        verify(publish).executeUpdate();
        assertThatThrownBy(() -> vectors.index(allowed, fragments))
                .hasMessage("Incomplete global generation");
        assertThatThrownBy(() -> vectors.index(allowed, fragments))
                .hasMessage("Incomplete embedding batch");
        assertThatThrownBy(() -> vectors.index(allowed, fragments))
                .hasMessage("Global generation contents changed");
        verify(publish, times(2)).executeUpdate();
        verify(insert, times(1)).executeBatch();
    }

    private static ResultSet manifestRows(AtomicReference<String> digest, String... chunks)
            throws Exception {
        var rows = mock(ResultSet.class);
        var position = new AtomicInteger(-1);
        when(rows.next()).thenAnswer(call -> position.incrementAndGet() < chunks.length);
        when(rows.getString(1)).thenAnswer(call -> digest.get());
        when(rows.getString(2)).thenAnswer(call -> chunks[position.get()]);
        return rows;
    }
}
