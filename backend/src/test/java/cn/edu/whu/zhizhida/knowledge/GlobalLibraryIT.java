package cn.edu.whu.zhizhida.knowledge;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import cn.edu.whu.zhizhida.IntegrationTestBase;
import cn.edu.whu.zhizhida.common.ResourceNotFoundException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.AnnotatedElementContext;
import org.junit.jupiter.api.extension.ExtensionContext;
import org.junit.jupiter.api.io.TempDir;
import org.junit.jupiter.api.io.TempDirFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.web.servlet.MvcResult;
import org.springframework.transaction.annotation.Transactional;
import org.springframework.transaction.support.TransactionTemplate;
import tools.jackson.databind.JsonNode;

class GlobalLibraryIT extends IntegrationTestBase {
    @Autowired private JdbcTemplate db;
    @Autowired private TransactionTemplate tx;

    static class ProjectTemp implements TempDirFactory {
        @Override
        public Path createTempDirectory(AnnotatedElementContext field, ExtensionContext test)
                throws Exception {
            Path project = Path.of("").toRealPath();
            if (project.endsWith("backend")) project = project.getParent();
            assertThat(project.resolve("backend/pom.xml")).isRegularFile();
            Path runtime = Files.createDirectories(project.resolve(".runtime"));
            assertThat(runtime.toRealPath()).isEqualTo(runtime);
            return Files.createTempDirectory(runtime, "global-it-");
        }
    }

    @Test
    @Transactional
    void syncKeepsHistoryAndSeparatesSharedAndPrivateSources(
            @TempDir(factory = ProjectTemp.class) Path temp) throws Exception {
        var store = new GlobalLibraryStore(db, tx);
        var catalog = new ReferenceLibrary();
        catalog.attachGlobal(store);
        var scanner = new GlobalLibraryScanner(catalog, new KnowledgeDocumentImporter());
        var root = Files.createDirectory(temp.resolve("library"));
        try (var library = new GlobalLibrary(store, scanner, root, temp.resolve("control"), null)) {
            library.synchronize(false);
            int seeds = catalog.entries().size();
            assertThat(store.known())
                    .hasSize(seeds)
                    .containsKeys("seed:mq-consumption", "seed:jg-rag-basis");
            int baseline = store.documents().size();
            assertThat(library.search("RocketMQ 消费确认和重试", 3).references())
                    .anyMatch(ref -> ref.url().contains("10consumerretrypolicy"));

            String body = "# 共享资料\n\nAlphaLibraryMarker 初始版本";
            Path a = Files.writeString(root.resolve("first.md"), body);
            Path copy = Files.writeString(root.resolve("copy.md"), body.replace("\n", "\r\n"));
            Files.writeString(root.resolve("seed.md"), catalog.preview("jg-rag-basis").content());
            long revision = store.revision();
            library.synchronize(true);
            assertThat(library.health()).containsEntry("dryRun", true).containsEntry("added", 3);
            assertThat(store.revision()).isEqualTo(revision);
            assertThat(store.localList()).isEmpty();
            library.synchronize(false);
            assertThat(store.known()).hasSize(seeds + 3);
            assertThat(store.documents()).hasSize(baseline + 1);
            assertThat(store.localList()).hasSize(1);
            String id = store.localList().getFirst().id();
            String hash = id.substring("global-".length());
            assertThat(catalog.preview(id).content()).isEqualTo(body);
            assertThat(library.search("AlphaLibraryMarker", 3).references())
                    .extracting(PublicReferenceSearch.Reference::url)
                    .containsExactly("/knowledge?reference=" + id);
            long published = store.revision();
            library.synchronize(false);
            assertThat(store.revision()).isEqualTo(published);
            assertThat(library.health())
                    .containsEntry("added", 0)
                    .containsEntry("unchanged", seeds + 3);

            // 同一来源发生变化时，旧内容仍由另一份完全相同的文件引用。
            String revised = "# 共享资料\n\nBetaLibraryMarker 新版本";
            Files.writeString(a, revised);
            library.synchronize(false);
            assertThat(library.health()).containsEntry("changed", 1);
            assertThat(store.localList()).hasSize(2);
            String newId = "global-" + PublicReferenceSearch.sha256(revised);
            assertThat(catalog.preview(newId).content()).isEqualTo(revised);
            assertThat(catalog.preview(id).content()).isEqualTo(body);

            Path renamed = Files.move(copy, root.resolve("renamed.md"));
            library.synchronize(false);
            assertThat(library.health()).containsEntry("added", 1).containsEntry("removed", 1L);
            assertThat(store.localList()).hasSize(2);
            assertThat(catalog.preview(id).sourceName()).isEqualTo("renamed.md");
            Files.move(renamed, temp.resolve("outside.md"));
            library.synchronize(false);
            assertThat(store.preview(hash)).isEmpty();
            assertThatThrownBy(() -> catalog.preview(id))
                    .isInstanceOf(ResourceNotFoundException.class);
            assertThat(library.search("AlphaLibraryMarker", 3).references()).isEmpty();
            assertThat(
                            db.queryForObject(
                                    "SELECT COUNT(*) FROM global_knowledge_versions WHERE content_hash=?",
                                    Integer.class,
                                    hash))
                    .isEqualTo(3);
            Files.move(temp.resolve("outside.md"), renamed);
            library.synchronize(false);
            assertThat(catalog.preview(id).content()).isEqualTo(body);
            assertThat(
                            db.queryForObject(
                                    "SELECT COUNT(*) FROM global_knowledge_versions WHERE content_hash=?",
                                    Integer.class,
                                    hash))
                    .isEqualTo(4);
            assertThat(store.documents()).hasSize(baseline + 2);

            // 目录暂不可用时不能把整批资料判为已移除。
            Files.move(root, temp.resolve("offline"));
            library.synchronize(false);
            assertThat(library.health()).containsEntry("complete", false);
            assertThat(catalog.preview(newId).content()).isEqualTo(revised);
            Files.move(temp.resolve("offline"), root);
            verifyLease(store, hash);
            verifyPrivateNotes(library);
        }
    }

    private void verifyLease(GlobalLibraryStore store, String hash) {
        String generation = PublicReferenceSearch.sha256(UUID.randomUUID().toString());
        store.reconcile(List.of(new GlobalLibraryStore.Job(generation, hash)), Set.of());
        var first = store.claim(generation).orElseThrow();
        assertThat(store.claim(generation)).isEmpty();
        assertThat(
                        db.update(
                                """
                UPDATE global_knowledge_index_jobs SET available_at=TIMESTAMPADD(SECOND,-1,CURRENT_TIMESTAMP(6))
                WHERE generation=? AND lease_id=?
                """,
                                generation,
                                first.token()))
                .isOne();
        assertThat(store.finish(first, true)).isFalse();
        var next = store.claim(generation).orElseThrow();
        assertThat(next.token()).isNotEqualTo(first.token());
        assertThat(store.finish(first, false)).isFalse();
        assertThat(store.finish(first, true)).isFalse();
        assertThat(store.states()).containsEntry(generation, "RUNNING");
        assertThat(store.finish(next, true)).isTrue();
        assertThat(store.states()).containsEntry(generation, "READY");
        assertThat(store.claim(generation)).isEmpty();
    }

    private void verifyPrivateNotes(GlobalLibrary library) throws Exception {
        String owner = registerUniqueUserToken("password123", "个人资料所有者");
        String other = registerUniqueUserToken("password123", "另一个账号");
        String marker = "personal" + UUID.randomUUID().toString().replace("-", "");
        var note =
                data(
                        performPost(
                                "/api/knowledge/documents",
                                Map.of("title", "个人资料", "content", "个人笔记 " + marker),
                                owner));
        String id = note.path("id").asString();
        String query = "/api/knowledge/search?query=" + marker;
        assertThat(data(performGet(query, owner))).hasSize(1);
        assertThat(data(performGet(query, other))).isEmpty();
        assertThat(performGet("/api/knowledge/documents/" + id, other).getResponse().getStatus())
                .isEqualTo(404);
        library.synchronize(false);
        assertThat(library.search(marker, 3).references()).isEmpty();

        try (var server = new PublicRagServer("127.0.0.1", 0, library);
                var client = HttpClient.newHttpClient()) {
            server.start();
            URI endpoint =
                    URI.create("http://127.0.0.1:" + server.port() + "/internal/public-rag/search");
            for (String field : List.of("scope", "userId", "documentIds")) {
                var request =
                        HttpRequest.newBuilder(endpoint)
                                .header("Content-Type", "application/json")
                                .POST(
                                        HttpRequest.BodyPublishers.ofString(
                                                objectMapper.writeValueAsString(
                                                        Map.of(
                                                                "query",
                                                                marker,
                                                                "topK",
                                                                1,
                                                                field,
                                                                List.of(id)))))
                                .build();
                assertThat(
                                client.send(request, HttpResponse.BodyHandlers.discarding())
                                        .statusCode())
                        .isEqualTo(400);
            }
        }
    }

    private JsonNode data(MvcResult response) throws Exception {
        assertThat(response.getResponse().getStatus()).isEqualTo(200);
        return objectMapper
                .readTree(response.getResponse().getContentAsString(StandardCharsets.UTF_8))
                .path("data");
    }
}
