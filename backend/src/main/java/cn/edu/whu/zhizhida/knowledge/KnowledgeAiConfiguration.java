package cn.edu.whu.zhizhida.knowledge;

import cn.edu.whu.zhizhida.ai.api.AiMode;
import cn.edu.whu.zhizhida.ai.api.GlobalVectorFactory;
import cn.edu.whu.zhizhida.ai.api.JsonChatClient;
import cn.edu.whu.zhizhida.ai.api.KnowledgeVectors;
import cn.edu.whu.zhizhida.ai.api.PublicVectorFactory;
import cn.edu.whu.zhizhida.interview.api.KnowledgeSnapshot;
import cn.edu.whu.zhizhida.knowledge.api.KnowledgeDocument.Hit;
import cn.edu.whu.zhizhida.knowledge.domain.KnowledgeText;
import java.io.IOException;
import java.nio.file.Path;
import java.util.Optional;
import java.util.stream.Collectors;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.transaction.support.TransactionTemplate;
import tools.jackson.databind.ObjectMapper;

@Configuration(proxyBeanMethods = false)
public class KnowledgeAiConfiguration {
    @Bean
    DefaultKnowledgeAnswerer knowledgeAnswerer(
            JsonChatClient client, ObjectMapper json, AiMode mode) {
        return new DefaultKnowledgeAnswerer(client, json, mode);
    }

    @Bean
    @ConditionalOnProperty(name = "agent.global-library.enabled", havingValue = "true")
    GlobalLibraryStore globalLibraryStore(JdbcTemplate db, TransactionTemplate tx) {
        return new GlobalLibraryStore(db, tx);
    }

    @Bean(initMethod = "start", destroyMethod = "close")
    @ConditionalOnProperty(name = "agent.global-library.enabled", havingValue = "true")
    GlobalLibrary globalLibrary(
            GlobalLibraryStore store,
            ReferenceLibrary library,
            KnowledgeDocumentImporter importer,
            Optional<GlobalVectorFactory> factory,
            KnowledgeRetrievalSettings settings,
            @Value("${agent.global-library.root}") String root,
            @Value("${agent.global-library.control}") String control) {
        return new GlobalLibrary(
                store,
                new GlobalLibraryScanner(library, importer),
                Path.of(root),
                Path.of(control),
                factory.map(f -> globalIndex(f, settings)).orElse(null));
    }

    static GlobalLibrary.Index globalIndex(
            GlobalVectorFactory factory, KnowledgeRetrievalSettings settings) {
        var vectors = factory.create();
        java.util.function.Function<KnowledgeSnapshot, KnowledgeVectors.Scope> scope =
                d -> new KnowledgeVectors.Scope(d.id(), d.version(), d.sha256());
        return new GlobalLibrary.Index(
                vectors.fingerprint(),
                docs -> vectors.published(docs.stream().map(scope).toList()),
                (doc, hits) ->
                        vectors.index(
                                scope.apply(doc),
                                hits.stream()
                                        .map(Hit::chunk)
                                        .map(
                                                c ->
                                                        new KnowledgeVectors.Fragment(
                                                                c.id(),
                                                                KnowledgeText.embeddingText(c)))
                                        .toList()),
                metrics -> new HybridKnowledgeSearch(vectors, metrics, settings));
    }

    @Bean(initMethod = "start", destroyMethod = "close")
    @ConditionalOnProperty(name = "agent.public-rag.enabled", havingValue = "true")
    PublicRagServer publicRagServer(
            ReferenceLibrary library,
            KnowledgeRetrievalSettings settings,
            Optional<PublicVectorFactory> factory,
            Optional<GlobalLibrary> global,
            @Value("${agent.public-rag.bind-host}") String host,
            @Value("${agent.public-rag.port}") int port)
            throws IOException {
        if (global.isPresent()) return new PublicRagServer(host, port, global.get());
        var builder = factory.map(f -> publicIndex(f, settings)).orElse(null);
        return new PublicRagServer(host, port, new PublicReferenceSearch(library, builder));
    }

    static PublicReferenceSearch.IndexBuilder publicIndex(
            PublicVectorFactory factory, KnowledgeRetrievalSettings settings) {
        return (documents, hits, metrics) -> {
            var vectors = factory.create();
            var grouped = hits.stream().collect(Collectors.groupingBy(Hit::documentId));
            for (var doc : documents) {
                var scope = new KnowledgeVectors.Scope(doc.id(), doc.version(), doc.sha256());
                vectors.index(
                        scope,
                        grouped.get(doc.id()).stream()
                                .map(Hit::chunk)
                                .map(
                                        c ->
                                                new KnowledgeVectors.Fragment(
                                                        c.id(), KnowledgeText.embeddingText(c)))
                                .toList());
            }
            return new HybridKnowledgeSearch(vectors, metrics, settings);
        };
    }
}
