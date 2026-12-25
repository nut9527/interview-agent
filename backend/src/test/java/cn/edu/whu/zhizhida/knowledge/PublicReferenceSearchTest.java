package cn.edu.whu.zhizhida.knowledge;

import static org.assertj.core.api.Assertions.*;
import static org.mockito.Mockito.*;

import cn.edu.whu.zhizhida.ai.LangChain4jKnowledgeVectors;
import cn.edu.whu.zhizhida.ai.api.KnowledgeVectors;
import dev.langchain4j.data.embedding.Embedding;
import dev.langchain4j.data.segment.TextSegment;
import dev.langchain4j.model.embedding.EmbeddingModel;
import dev.langchain4j.model.output.Response;
import dev.langchain4j.store.embedding.inmemory.InMemoryEmbeddingStore;
import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.util.List;
import java.util.stream.IntStream;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.json.JsonMapper;

class PublicReferenceSearchTest {
    private final ReferenceLibrary library = new ReferenceLibrary();

    PublicReferenceSearchTest() throws IOException {}

    @Test
    void separatePublicStoreDoesNotRelaxPersonalScopesOrExposeSameId() {
        var model = mock(EmbeddingModel.class);
        var value = Embedding.from(new float[] {1, 0});
        when(model.embed(anyString())).thenReturn(Response.from(value));
        when(model.embedAll(anyList())).thenReturn(Response.from(List.of(value)));
        var personal =
                new LangChain4jKnowledgeVectors(
                        model, new InMemoryEmbeddingStore<TextSegment>(), "same");
        var shared = LangChain4jKnowledgeVectors.publicLibrary(model, "same", 0.55);
        var scopes =
                IntStream.range(0, 6)
                        .mapToObj(i -> new KnowledgeVectors.Scope("doc" + i, 1, "same"))
                        .toList();
        var scope = scopes.getFirst();
        personal.index(scope, List.of(new KnowledgeVectors.Fragment("private", "private note")));
        assertThatThrownBy(() -> personal.search(scopes, "note", 3))
                .isInstanceOf(IllegalArgumentException.class);
        assertThat(shared.search(scopes, "note", 3)).isEmpty();
        shared.index(scope, List.of(new KnowledgeVectors.Fragment("public", "public note")));
        assertThat(shared.search(scopes, "note", 3))
                .containsExactly(new KnowledgeVectors.Match(scope, "public"));
        assertThat(personal.search(List.of(scope), "note", 3))
                .containsExactly(new KnowledgeVectors.Match(scope, "private"));
    }

    @Test
    void buildIsAtomicAndQueryFailureIsReportedAsLexical() throws Exception {
        var partial = mock(KnowledgeVectors.class);
        doThrow(new IllegalStateException("incomplete")).when(partial).index(any(), anyList());
        var ready = mock(KnowledgeVectors.class);
        when(ready.search(anyList(), anyString(), anyInt()))
                .thenReturn(List.of())
                .thenThrow(new IllegalStateException());
        var stores = List.of(partial, ready).iterator();
        try (var index =
                new PublicReferenceSearch(
                        library,
                        KnowledgeAiConfiguration.publicIndex(
                                stores::next, new KnowledgeRetrievalSettings()))) {
            assertThatThrownBy(index::buildIndex).isInstanceOf(IllegalStateException.class);
            assertThat(index.needsIndex()).isTrue();
            assertThat(index.search("TTL", 1).mode()).isEqualTo("bm25f");
            index.buildIndex();
            assertThat(index.needsIndex()).isFalse();
            assertThat(index.search("TTL", 1).mode()).isEqualTo("hybrid");
            var result = index.search("TTL", 1);
            assertThat(result.mode()).isEqualTo("bm25f");
            assertThat(result.references().getFirst().url())
                    .isEqualTo("https://redis.io/docs/latest/commands/expire/");
            assertThat(index.health()).containsEntry("fallbacks", 1L);
            verify(ready, times(2))
                    .search(
                            argThat(
                                    scopes ->
                                            scopes.size() >= 31
                                                    && scopes.stream()
                                                            .allMatch(
                                                                    s ->
                                                                            s.documentId()
                                                                                    .startsWith(
                                                                                            "public:"))),
                            eq("TTL"),
                            eq(30));
            verify(partial, never()).search(anyList(), anyString(), anyInt());
        }
    }

    @Test
    void fullTextBeyondTheSummaryIsRetrievableAndNoLinkIsInvented() throws Exception {
        var catalog = mock(ReferenceLibrary.class);
        var article =
                new ReferenceLibrary.Entry(
                        "article",
                        "存储",
                        "db",
                        "notes.md",
                        "测试",
                        "docs/notes.md",
                        "https://example.org/notes",
                        "数据库读写笔记",
                        List.of("数据库"),
                        "数据库");
        var unlinked =
                new ReferenceLibrary.Entry(
                        "local",
                        "本地",
                        "db",
                        "local.md",
                        "测试",
                        "docs/local.md",
                        null,
                        null,
                        List.of(),
                        null);
        when(catalog.entries()).thenReturn(List.of(article, unlinked));
        when(catalog.content(article)).thenReturn("## 独有章节\n\nSnapshotMarker 见正文中的示例。");
        try (var index = new PublicReferenceSearch(catalog, null)) {
            var rows = index.search("SnapshotMarker", 3).references();
            assertThat(rows)
                    .extracting(PublicReferenceSearch.Reference::url)
                    .containsExactly(article.url());
            assertThat(rows.getFirst().summary()).isEqualTo(article.summary());
            verify(catalog, never()).content(unlinked);
            assertThat(index.search("UnknownPrivateMarker", 3).references()).isEmpty();
        }
    }

    @Test
    void supportedExactTitleOutranksIncidentalSummaryMatches() {
        String title = "AbstractQueuedSynchronizer AQS 队列同步器";
        String text = "# " + title + "\n\nAQS 记录同步状态，获取失败的线程可以进入等待队列。";
        var article = globalDoc(title, null, text);
        var docs =
                List.of(
                        article,
                        globalDoc("线程池", "任务进入阻塞队列。", "线程池管理任务。"),
                        globalDoc("缓存更新", "同步写入数据。", "缓存更新策略。"),
                        globalDoc("进程通信", "消息队列传递消息。", "进程间通信方式。"));
        try (var index = new PublicReferenceSearch(docs)) {
            var first = index.search(title, 3).references().getFirst();
            assertThat(first.url()).isEqualTo("/knowledge?reference=global-" + article.hash());
            assertThat(index.search("ＡＱＳ 完全无关内容", 3).references()).isEmpty();
        }
    }

    @Test
    void exactTitleAloneCannotBypassBodyEvidence() {
        String title = "队列同步器";
        var article = globalDoc(title, null, "消息队列负责传递消息。");
        try (var index = new PublicReferenceSearch(List.of(article))) {
            assertThat(index.search(title, 3).references()).isEmpty();
        }
    }

    private static GlobalLibraryStore.Doc globalDoc(String title, String summary, String text) {
        var meta = new GlobalLibraryStore.Meta(title, "topic", "local", null, summary, List.of());
        String hash = PublicReferenceSearch.sha256(text);
        return new GlobalLibraryStore.Doc("file:" + hash, hash, meta, text);
    }

    @Test
    void internalPortOnlyAcceptsBoundedReadOnlyPublicQueries() throws Exception {
        try (var server =
                        new PublicRagServer(
                                "127.0.0.1", 0, new PublicReferenceSearch(library, null));
                var http = HttpClient.newHttpClient()) {
            server.start();
            URI uri =
                    URI.create("http://127.0.0.1:" + server.port() + "/internal/public-rag/search");
            String good = "{\"query\":\"RocketMQ 消费重试\",\"topK\":1}";
            var response = post(http, uri, good);
            assertThat(response.statusCode()).isEqualTo(200);
            var json = new JsonMapper().readTree(response.body());
            assertThat(json.path("mode").asString()).isEqualTo("bm25f");
            assertThat(json.path("references").get(0).path("url").asString())
                    .contains("10consumerretrypolicy");
            for (String invalid :
                    List.of(
                            good + "{}",
                            good.replace("1}", "1.5}"),
                            good.replace("1}", "0}"),
                            good.replace("1}", "4}"),
                            good.replace("1}", "1,\"topK\":2}"),
                            good.replace("1}", "1,\"documentId\":\"private\"}"),
                            good.replace("1}", "1,\"userId\":2}"),
                            good.replace("RocketMQ", "a".repeat(301)),
                            "{}",
                            "null",
                            "{")) {
                assertThat(post(http, uri, invalid).statusCode()).as(invalid).isEqualTo(400);
            }
            assertThat(post(http, uri, " ".repeat(4097)).statusCode()).isEqualTo(413);
            assertThat(post(http, uri.resolve("?scope=private"), good).statusCode()).isEqualTo(404);
            var auth =
                    HttpRequest.newBuilder(uri)
                            .header("Authorization", "Bearer ignored")
                            .GET()
                            .build();
            assertThat(http.send(auth, HttpResponse.BodyHandlers.discarding()).statusCode())
                    .isEqualTo(403);
        }
    }

    private HttpResponse<String> post(HttpClient client, URI uri, String body) throws Exception {
        return client.send(
                HttpRequest.newBuilder(uri)
                        .header("Content-Type", "application/json")
                        .POST(HttpRequest.BodyPublishers.ofString(body))
                        .build(),
                HttpResponse.BodyHandlers.ofString());
    }
}
