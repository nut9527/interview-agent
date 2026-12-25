package cn.edu.whu.zhizhida.knowledge;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

import cn.edu.whu.zhizhida.IntegrationTestBase;
import cn.edu.whu.zhizhida.ai.api.ModelUsage;
import cn.edu.whu.zhizhida.ai.api.ToolCallingChatClient;
import cn.edu.whu.zhizhida.common.Sha256;
import cn.edu.whu.zhizhida.interview.api.KnowledgeSnapshot;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.test.context.TestPropertySource;
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.web.servlet.MvcResult;
import tools.jackson.databind.JsonNode;

@TestPropertySource(
        properties = {
            "ai.provider=deepseek",
            "knowledge.material-analysis.enabled=true",
            "knowledge.material-analysis.worker-enabled=false"
        })
class KnowledgeMaterialAnalysisIT extends IntegrationTestBase {
    private static final String ENDPOINT = "/api/knowledge/material-analyses";
    @MockitoBean ToolCallingChatClient client;
    @Autowired KnowledgeMaterialAnalysis analysis;

    @Test
    void explicitPairIsVersionedIdempotentAndRevokedWithEitherSource() throws Exception {
        when(client.configuration())
                .thenReturn(new ToolCallingChatClient.Config("fixture", "disabled", "fixture-v1"));
        when(client.complete(any()))
                .thenAnswer(
                        call -> {
                            ToolCallingChatClient.Request request = call.getArgument(0);
                            assertThat(request.attemptId()).startsWith("material-");
                            assertThat(request.tools()).isEmpty();
                            assertThat(request.toolsAllowed()).isFalse();
                            var input =
                                    objectMapper.readTree(
                                            request.messages()
                                                    .getLast()
                                                    .path("content")
                                                    .asString());
                            var verdict = objectMapper.createObjectNode();
                            var finding =
                                    verdict.putArray("findings")
                                            .addObject()
                                            .put("kind", "CONFLICT")
                                            .put("clarification", "请说明正常路径采用哪种 ACK 时机。");
                            for (String side : List.of("left", "right")) {
                                var excerpt = input.path(side).path("excerpts").get(0);
                                finding.putObject(side)
                                        .put("chunkId", excerpt.path("chunkId").asString())
                                        .put("quote", excerpt.path("text").asString())
                                        .put("condition", "订单服务正常消费");
                            }
                            return new ToolCallingChatClient.Response(
                                    objectMapper
                                            .createObjectNode()
                                            .put("content", verdict.toString()),
                                    "stop",
                                    new ModelUsage(ModelUsage.Status.REPORTED, 100L, 30L, 130L));
                        });
        String token = registerUniqueUserToken("password123", "资料分析");
        String other = registerUniqueUserToken("password123", "另一个账户");
        long owner = data(performGet("/api/users/me", token)).path("id").asLong();
        var a = create(token, "事务方案", "订单服务正常消费时，在数据库事务提交后才发送 ACK。");
        var b = create(token, "消息方案", "订单服务正常消费时，收到消息后立即发送 ACK。");
        String aId = a.path("id").asString();
        String bId = b.path("id").asString();
        var request = Map.of("leftDocumentId", aId, "rightDocumentId", bId);
        var job = data(performPost(ENDPOINT, request, token));
        String id = job.path("id").asString();
        assertThat(job.path("status").asString()).isEqualTo("PENDING");
        assertThat(performGet(ENDPOINT + "/" + id, other).getResponse().getStatus()).isEqualTo(404);
        assertThat(performPost(ENDPOINT, request, other).getResponse().getStatus()).isEqualTo(404);
        var reverse =
                data(
                        performPost(
                                ENDPOINT,
                                Map.of("leftDocumentId", bId, "rightDocumentId", aId),
                                token));
        assertThat(reverse.path("id").asString()).isEqualTo(id);

        assertThat(analysis.processNext()).isTrue();
        assertThat(analysis.processNext()).isFalse();
        var saved = data(performGet(ENDPOINT + "/" + id, token));
        assertThat(saved.path("status").asString()).isEqualTo("READY");
        assertThat(saved.path("totalTokens").asLong()).isEqualTo(130);
        assertThat(saved.at("/scope/leftCompared").asInt()).isEqualTo(1);
        assertThat(saved.at("/findings/0/kind").asString()).isEqualTo("CONFLICT");
        var frozen = List.of(snapshot(a), snapshot(b));
        assertThat(analysis.find(owner, frozen)).hasSize(1);
        assertThat(analysis.find(owner, List.of(snapshot(a)))).isEmpty();

        var edit =
                data(
                        performPut(
                                "/api/knowledge/documents/" + aId + "/content",
                                Map.of("expectedVersion", 1, "content", "订单服务正常消费时，业务事务提交完才能 ACK。"),
                                token));
        // Worker will find the already opted-in pair's new version even before another explicit
        // request.
        assertThat(analysis.find(owner, List.of(snapshot(edit), snapshot(b)))).isEmpty();
        assertThat(analysis.processNext()).isTrue();
        assertThat(analysis.find(owner, List.of(snapshot(edit), snapshot(b)))).hasSize(1);
        assertThat(analysis.find(owner, frozen)).hasSize(1);
        var latest = data(performPost(ENDPOINT, request, token));
        assertThat(latest.path("status").asString()).isEqualTo("READY");
        assertThat(latest.path("id").asString()).isNotEqualTo(id);
        assertThat(analysis.processNext()).isFalse();
        verify(client, times(2)).complete(any());

        assertThat(
                        performDelete("/api/knowledge/documents/" + bId, token)
                                .getResponse()
                                .getStatus())
                .isEqualTo(200);
        assertThat(performGet(ENDPOINT + "/" + id, token).getResponse().getStatus()).isEqualTo(404);
        assertThat(analysis.find(owner, frozen)).isEmpty();
    }

    private JsonNode create(String token, String title, String text) throws Exception {
        return data(
                performPost(
                        "/api/knowledge/documents",
                        Map.of("title", title, "content", text),
                        token));
    }

    private JsonNode data(MvcResult result) throws Exception {
        var response = result.getResponse();
        assertThat(response.getStatus())
                .as(response.getContentAsString(StandardCharsets.UTF_8))
                .isEqualTo(200);
        return objectMapper
                .readTree(response.getContentAsString(StandardCharsets.UTF_8))
                .path("data");
    }

    private static KnowledgeSnapshot snapshot(JsonNode doc) {
        String text = doc.path("content").asString();
        return new KnowledgeSnapshot(
                doc.path("id").asString(),
                doc.path("title").asString(),
                "",
                doc.path("version").asInt(),
                Sha256.hex(text),
                text,
                List.of());
    }
}
