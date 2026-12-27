package cn.edu.whu.zhizhida.ai;

import static org.assertj.core.api.Assertions.*;
import static org.mockito.Mockito.*;

import cn.edu.whu.zhizhida.ai.api.KnowledgeVectors.Fragment;
import cn.edu.whu.zhizhida.ai.api.KnowledgeVectors.Scope;
import dev.langchain4j.data.embedding.Embedding;
import dev.langchain4j.model.embedding.EmbeddingModel;
import dev.langchain4j.model.openai.OpenAiEmbeddingModel;
import dev.langchain4j.model.openai.OpenAiEmbeddingModel.OpenAiEmbeddingModelBuilder;
import dev.langchain4j.model.output.Response;
import dev.langchain4j.store.embedding.pgvector.PgVectorEmbeddingStore;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.Duration;
import java.util.List;
import javax.sql.DataSource;
import org.junit.jupiter.api.Test;
import org.mockito.ArgumentCaptor;
import org.postgresql.ds.PGSimpleDataSource;
import org.springframework.test.util.ReflectionTestUtils;

class PgGlobalVectorsTest {
    private final EmbeddingModel model = mock(EmbeddingModel.class);
    private final DataSource db = mock(DataSource.class);
    private final PgGlobalVectors vectors = new PgGlobalVectors(model, db, "fixture", 512, 0.55);
    private final Scope global = new Scope("global:seed", 1, "sha");
    private final Fragment fragment = new Fragment("a", "text");

    @Test
    void theGlobalQueryOptionDoesNotReachMaintenanceOrPersonalConnections() {
        var config = new KnowledgeVectorConfiguration();
        var url = "http://127.0.0.1:18093/v1";
        var globalStore =
                config.globalVectorFactory(
                                url,
                                "bge",
                                512,
                                "test",
                                "127.0.0.1",
                                5432,
                                "vectordb",
                                "user",
                                "fixture",
                                0.55)
                        .create();
        var query = (PGSimpleDataSource) ReflectionTestUtils.getField(globalStore, "searchData");
        var maintenance = (PGSimpleDataSource) ReflectionTestUtils.getField(globalStore, "data");
        assertThat(query.getOptions()).isEqualTo("-c lock_timeout=500ms");
        assertThat(maintenance.getOptions()).isNullOrEmpty();

        // 捕获实际构造的个人数据源，避免触发第三方存储初始化或真实网络连接。
        try (var stores = mockStatic(PgVectorEmbeddingStore.class)) {
            var builder = mock(PgVectorEmbeddingStore.DatasourceBuilder.class, RETURNS_SELF);
            stores.when(PgVectorEmbeddingStore::datasourceBuilder).thenReturn(builder);
            when(builder.build()).thenReturn(mock(PgVectorEmbeddingStore.class));
            config.knowledgeVectors(
                    url,
                    "bge",
                    512,
                    "test",
                    "127.0.0.1",
                    5432,
                    "vectordb",
                    "user",
                    "fixture",
                    0.55);
            var source = ArgumentCaptor.forClass(PGSimpleDataSource.class);
            verify(builder).datasource(source.capture());
            assertThat(source.getValue()).isNotSameAs(query).isNotSameAs(maintenance);
            assertThat(source.getValue().getOptions()).isNullOrEmpty();
        }
    }

    @Test
    void onlyTheOnlineGlobalSearchConnectionLimitsPostgresLockWaits() throws Exception {
        var builder = mock(OpenAiEmbeddingModelBuilder.class, RETURNS_SELF);
        var fake = mock(OpenAiEmbeddingModel.class);
        when(builder.build()).thenReturn(fake);
        when(fake.embed("lookup")).thenReturn(Response.from(Embedding.from(new float[] {1, 0})));
        try (var builders = mockStatic(OpenAiEmbeddingModel.class);
                var sources = mockConstruction(PGSimpleDataSource.class)) {
            builders.when(OpenAiEmbeddingModel::builder).thenReturn(builder);
            var subject =
                    new KnowledgeVectorConfiguration()
                            .globalVectorFactory(
                                    "http://127.0.0.1:18093/v1",
                                    "bge",
                                    2,
                                    "test",
                                    "pgvector",
                                    5432,
                                    "vectors",
                                    "user",
                                    "fixture",
                                    0.55)
                            .create();
            assertThat(sources.constructed()).hasSize(2);
            var maintenance = sources.constructed().getFirst();
            var search = sources.constructed().getLast();
            verify(search).setOptions("-c lock_timeout=500ms");
            verify(maintenance, never()).setOptions(anyString());
            for (var source : sources.constructed()) {
                verify(source).setConnectTimeout(3);
                verify(source).setSocketTimeout(3);
            }
            when(maintenance.getConnection()).thenThrow(new SQLException("maintenance"));
            when(search.getConnection()).thenThrow(new SQLException("search"));
            assertThatThrownBy(() -> subject.search(List.of(global), "lookup", 1))
                    .hasRootCauseMessage("search");
            assertThatThrownBy(() -> subject.index(global, List.of(fragment)))
                    .hasRootCauseMessage("maintenance");
            assertThatThrownBy(() -> subject.published(List.of(global)))
                    .hasRootCauseMessage("maintenance");
            assertThatThrownBy(() -> subject.remove(global, subject.fingerprint()))
                    .hasRootCauseMessage("maintenance");
            verify(search).getConnection();
            verify(maintenance, times(3)).getConnection();
        }
    }

    @Test
    void batchWriterHasLongerTimeoutWithoutExtendingOnlineQueries() throws Exception {
        var onlineBuilder = mock(OpenAiEmbeddingModelBuilder.class, RETURNS_SELF);
        var batchBuilder = mock(OpenAiEmbeddingModelBuilder.class, RETURNS_SELF);
        var online = mock(OpenAiEmbeddingModel.class);
        var batch = mock(OpenAiEmbeddingModel.class);
        when(onlineBuilder.build()).thenReturn(online);
        when(batchBuilder.build()).thenReturn(batch);
        var connection = mock(Connection.class);
        var statement = mock(PreparedStatement.class);
        var rows = mock(ResultSet.class);
        when(db.getConnection()).thenReturn(connection);
        when(connection.prepareStatement(anyString())).thenReturn(statement);
        when(statement.executeQuery()).thenReturn(rows);
        when(batch.embedAll(anyList())).thenThrow(new IllegalStateException("batch"));
        when(online.embed("lookup")).thenThrow(new IllegalStateException("online"));
        try (var builders = mockStatic(OpenAiEmbeddingModel.class)) {
            builders.when(OpenAiEmbeddingModel::builder).thenReturn(onlineBuilder, batchBuilder);
            var subject =
                    KnowledgeVectorConfiguration.globalEmbeddings(
                                    "http://127.0.0.1:18092/v1", "bge", "test", 512, db, 0.55)
                            .create();
            verify(onlineBuilder).timeout(Duration.ofMillis(1800));
            verify(batchBuilder).timeout(Duration.ofSeconds(15));
            assertThatThrownBy(() -> subject.index(global, List.of(fragment))).hasMessage("batch");
            assertThatThrownBy(() -> subject.search(List.of(global), "lookup", 1))
                    .hasMessage("online");
        }
    }

    @Test
    void rejectsAnyPrivateScopeBeforeTouchingEmbeddingOrStorage() {
        var privateScope = new Scope("private:secret", 1, "sha");
        assertThatIllegalArgumentException()
                .isThrownBy(() -> vectors.index(privateScope, List.of(fragment)));
        assertThatIllegalArgumentException()
                .isThrownBy(() -> vectors.remove(privateScope, vectors.fingerprint()));
        assertThatIllegalArgumentException()
                .isThrownBy(() -> vectors.search(List.of(global, privateScope), "test", 1));
        assertThatIllegalArgumentException()
                .isThrownBy(() -> vectors.published(List.of(privateScope)));
        assertThat(vectors.published(List.of())).isEmpty();
        assertThat(vectors.search(List.of(), "test", 1)).isEmpty();
        verifyNoInteractions(model, db);
    }

    @Test
    void validatesBatchAndQueryBeforeStorage() {
        assertThatIllegalArgumentException().isThrownBy(() -> vectors.index(global, List.of()));
        assertThatIllegalArgumentException()
                .isThrownBy(() -> vectors.index(global, List.of(fragment, fragment)));
        assertThatIllegalArgumentException()
                .isThrownBy(
                        () -> vectors.index(global, List.of(new Fragment("a", "x".repeat(4001)))));
        assertThatIllegalArgumentException()
                .isThrownBy(() -> vectors.search(List.of(global), "", 1));
        assertThatIllegalArgumentException()
                .isThrownBy(() -> vectors.search(List.of(global), "test", 101));
        verifyNoInteractions(model, db);
        when(model.embed("test")).thenReturn(Response.from(Embedding.from(new float[] {1f})));
        assertThatIllegalArgumentException()
                .isThrownBy(() -> vectors.search(List.of(global), "test", 1));
        verifyNoInteractions(db);
    }

    @Test
    void changedThresholdDoesNotInvalidateIndexedContent() {
        var tuned = new PgGlobalVectors(model, db, "fixture", 512, 0.7);
        assertThat(tuned.fingerprint()).isEqualTo(vectors.fingerprint());
        assertThat(tuned.retrievalFingerprint()).isNotEqualTo(vectors.retrievalFingerprint());
        assertThat(new PgGlobalVectors(model, db, "new", 512, 0.55).fingerprint())
                .isNotEqualTo(vectors.fingerprint());
        assertThat(new PgGlobalVectors(model, db, "fixture", 1024, 0.55).fingerprint())
                .isNotEqualTo(vectors.fingerprint());
    }
}
