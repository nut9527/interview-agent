package cn.edu.whu.zhizhida.knowledge;

import static org.assertj.core.api.Assertions.assertThat;

import cn.edu.whu.zhizhida.ai.LangChain4jKnowledgeVectors;
import cn.edu.whu.zhizhida.ai.LangChain4jReferenceClient;
import dev.langchain4j.model.openai.OpenAiEmbeddingModel;
import java.time.Duration;
import java.util.Optional;
import tools.jackson.databind.json.JsonMapper;

/** 仅在断网的 Docker 验收网络运行。服务和对接客户端均复用正式实现。 */
public final class PublicRagDockerProbe {
    public static void main(String[] args) throws Exception {
        if (args.length == 1 && "client".equals(args[0])) {
            try (var client = new LangChain4jReferenceClient("http://mcp-reference:18091/mcp")) {
                var text = client.search("RocketMQ 消费确认和重试", 3);
                var rows = new JsonMapper().readTree(text);
                assertThat(rows.size()).isBetween(1, 3);
                assertThat(rows.get(0).path("url").asString())
                        .isEqualTo(
                                "https://rocketmq.apache.org/docs/featureBehavior/10consumerretrypolicy/");
                System.out.println("LangChain4j MCP reference_search: OK");
            }
            return;
        }
        var embedding =
                OpenAiEmbeddingModel.builder()
                        .baseUrl("http://127.0.0.1:18093/v1")
                        .modelName("bge-small-zh-v1.5-q")
                        .apiKey("local")
                        .dimensions(512)
                        .maxRetries(0)
                        .timeout(Duration.ofMillis(1800))
                        .build();
        cn.edu.whu.zhizhida.ai.api.PublicVectorFactory factory =
                () ->
                        LangChain4jKnowledgeVectors.publicLibrary(
                                embedding, "bge-small-zh-v1.5-q:512", 0.55);
        var library = new ReferenceLibrary();
        var settings = new KnowledgeRetrievalSettings();
        if (args.length == 1 && "sample".equals(args[0])) {
            assertThat(library.preview("import-probe").content()).contains("PublicImportSentinel");
            try (var search =
                    new PublicReferenceSearch(
                            library, KnowledgeAiConfiguration.publicIndex(factory, settings))) {
                search.buildIndex();
                var result = search.search("PublicImportSentinel", 1);
                assertThat(result.mode()).isEqualTo("hybrid");
                assertThat(result.references())
                        .extracting(PublicReferenceSearch.Reference::url)
                        .containsExactly("https://example.org/probe");
                System.out.println(
                        "Imported Markdown, public preview and hybrid body retrieval: OK");
            }
            return;
        }
        var server =
                new KnowledgeAiConfiguration()
                        .publicRagServer(
                                library,
                                settings,
                                Optional.of(factory),
                                Optional.empty(),
                                "0.0.0.0",
                                18094);
        Runtime.getRuntime().addShutdownHook(new Thread(server::close));
        server.start();
    }

    private PublicRagDockerProbe() {}
}
