package cn.edu.whu.zhizhida.ai;

import cn.edu.whu.zhizhida.ai.api.GlobalVectorFactory;
import cn.edu.whu.zhizhida.ai.api.KnowledgeVectors;
import cn.edu.whu.zhizhida.ai.api.PublicVectorFactory;
import dev.langchain4j.model.openai.OpenAiEmbeddingModel;
import dev.langchain4j.store.embedding.pgvector.PgVectorEmbeddingStore;
import java.time.Duration;
import javax.sql.DataSource;
import org.postgresql.ds.PGSimpleDataSource;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

/** 连接部署配置指定的嵌入服务与 pgvector；索引表由部署初始化。 */
@Configuration(proxyBeanMethods = false)
@ConditionalOnProperty(name = "agent.vector.enabled", havingValue = "true")
public class KnowledgeVectorConfiguration {
    @Bean
    @ConditionalOnProperty(name = "agent.public-rag.enabled", havingValue = "true")
    PublicVectorFactory publicVectorFactory(
            @Value("${agent.vector.embedding-url}") String url,
            @Value("${agent.vector.embedding-model}") String model,
            @Value("${agent.vector.dimension}") int dimension,
            @Value("${agent.vector.embedding-version}") String version,
            @Value("${agent.vector.min-score:0.55}") double minScore) {
        var embedding = embedding(url, model, dimension, Duration.ofMillis(1800));
        return () ->
                LangChain4jKnowledgeVectors.publicLibrary(
                        embedding, model + ":" + dimension + ":" + version, minScore);
    }

    private static OpenAiEmbeddingModel embedding(
            String url, String model, int dimension, Duration timeout) {
        var uri = java.net.URI.create(url);
        if (!java.util.List.of("http", "https").contains(uri.getScheme())
                || uri.getHost() == null
                || uri.getUserInfo() != null
                || uri.getQuery() != null
                || uri.getFragment() != null
                || dimension < 1
                || dimension > 4096)
            throw new IllegalArgumentException(
                    "Embedding endpoint must be an HTTP(S) URL with valid dimensions");
        return OpenAiEmbeddingModel.builder()
                .baseUrl(url)
                .modelName(model)
                .apiKey("local")
                .dimensions(dimension)
                .maxRetries(0)
                .timeout(timeout)
                .build();
    }

    private static PGSimpleDataSource postgres(
            String host, int port, String database, String user, String password) {
        var data = new PGSimpleDataSource();
        data.setServerNames(new String[] {host});
        data.setPortNumbers(new int[] {port});
        data.setDatabaseName(database);
        data.setUser(user);
        data.setPassword(password);
        data.setConnectTimeout(3);
        data.setSocketTimeout(3);
        return data;
    }

    @Bean
    @ConditionalOnProperty(name = "agent.global-library.enabled", havingValue = "true")
    GlobalVectorFactory globalVectorFactory(
            @Value("${agent.vector.embedding-url}") String url,
            @Value("${agent.vector.embedding-model}") String model,
            @Value("${agent.vector.dimension}") int dimension,
            @Value("${agent.vector.embedding-version}") String version,
            @Value("${agent.vector.pg-host:127.0.0.1}") String host,
            @Value("${agent.vector.pg-port:5432}") int port,
            @Value("${agent.vector.pg-database}") String database,
            @Value("${agent.vector.pg-user}") String user,
            @Value("${agent.vector.pg-password}") String password,
            @Value("${agent.vector.min-score:0.55}") double minScore) {
        var data = postgres(host, port, database, user, password);
        // 客户端超时断开后，PostgreSQL 仍可能一直等锁。只限制全局检索连接，
        // 不改变索引写入、发布检查或个人库连接的会话参数。
        var search = postgres(host, port, database, user, password);
        search.setOptions("-c lock_timeout=500ms");
        return globalEmbeddings(url, model, version, dimension, data, search, minScore);
    }

    /** 正式配置与 Docker 验收使用相同的超时。离线批处理不能拉长在线 MCP 的请求时限。 */
    public static GlobalVectorFactory globalEmbeddings(
            String url,
            String model,
            String version,
            int dimension,
            DataSource data,
            double minScore) {
        return globalEmbeddings(url, model, version, dimension, data, data, minScore);
    }

    private static GlobalVectorFactory globalEmbeddings(
            String url,
            String model,
            String version,
            int dimension,
            DataSource data,
            DataSource search,
            double minScore) {
        var query = embedding(url, model, dimension, Duration.ofMillis(1800));
        var index = embedding(url, model, dimension, Duration.ofSeconds(15));
        String profile = model + ":" + version;
        return () -> new PgGlobalVectors(query, index, data, search, profile, dimension, minScore);
    }

    @Bean
    KnowledgeVectors knowledgeVectors(
            @Value("${agent.vector.embedding-url}") String url,
            @Value("${agent.vector.embedding-model}") String model,
            @Value("${agent.vector.dimension}") int dimension,
            @Value("${agent.vector.embedding-version}") String version,
            @Value("${agent.vector.pg-host:127.0.0.1}") String host,
            @Value("${agent.vector.pg-port:5432}") int port,
            @Value("${agent.vector.pg-database}") String database,
            @Value("${agent.vector.pg-user}") String user,
            @Value("${agent.vector.pg-password}") String password,
            @Value("${agent.vector.min-score:0.55}") double minScore) {
        var embedding = embedding(url, model, dimension, Duration.ofSeconds(3));
        var data = postgres(host, port, database, user, password);
        var store =
                PgVectorEmbeddingStore.datasourceBuilder()
                        .datasource(data)
                        .table("knowledge_vectors")
                        .dimension(dimension)
                        .createTable(false)
                        .skipCreateVectorExtension(true)
                        .dropTableFirst(false)
                        .build();
        return new LangChain4jKnowledgeVectors(
                embedding, store, model + ":" + dimension + ":" + version, minScore);
    }
}
