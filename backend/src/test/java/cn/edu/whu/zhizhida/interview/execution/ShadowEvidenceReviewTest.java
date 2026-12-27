package cn.edu.whu.zhizhida.interview.execution;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import cn.edu.whu.zhizhida.ai.api.AiMode;
import cn.edu.whu.zhizhida.ai.api.ToolCallingChatClient;
import cn.edu.whu.zhizhida.interview.EvidenceReviewModel;
import java.util.List;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.json.JsonMapper;

class ShadowEvidenceReviewTest {
    private final JsonMapper json = new JsonMapper();
    private final ShadowReviewCandidate candidate =
            new ShadowReviewCandidate(
                    "RESPONSIBILITY",
                    "候选人说自己实现了进度恢复。",
                    List.of(
                            new ShadowReviewCandidate.Source(
                                    "E1",
                                    "ANSWER_SELF_REPORT",
                                    "v1",
                                    "我做了进度恢复",
                                    "我做了进度恢复，后台是同事写的。")));

    @Test
    void isolatedReviewKeepsAttributionAndDoesNotSupplyToolsOrExtraContext() {
        var client =
                new ToolCallingChatClient() {
                    @Override
                    public Config configuration() {
                        return new Config("test", "disabled", "test");
                    }

                    @Override
                    public Response complete(Request request) {
                        assertThat(request.toolsAllowed()).isFalse();
                        assertThat(request.tools()).isEmpty();
                        assertThat(request.messages()).hasSize(2);
                        assertThat(request.messages().getFirst().path("role").asString())
                                .isEqualTo("system");
                        assertThat(request.messages().getFirst().path("content").asString())
                                .contains("忠实转述", "实际实施", "直接互斥", "缺少证明");
                        assertThat(request.messages().getLast().path("role").asString())
                                .isEqualTo("user");
                        assertThat(
                                        json.readTree(
                                                request.messages()
                                                        .getLast()
                                                        .path("content")
                                                        .asString()))
                                .isEqualTo(json.valueToTree(candidate));
                        var verdict =
                                json.createObjectNode()
                                        .put("status", "SUPPORTED")
                                        .put("reason", "原回答支持候选人的转述，未验证上线效果。");
                        verdict.putArray("citations")
                                .addObject()
                                .put("sourceId", "E1")
                                .put("quote", "我做了进度恢复");
                        return new Response(
                                json.createObjectNode().put("content", verdict.toString()),
                                "stop",
                                null);
                    }
                };
        var baseline =
                new EvidenceReviewModel(client, json, AiMode.MODEL, EvidenceReviewModel.Policy.V2);
        var revised =
                new EvidenceReviewModel(client, json, AiMode.MODEL, EvidenceReviewModel.Policy.V3);
        var focus =
                new EvidenceReviewModel(
                        client, json, AiMode.MODEL, EvidenceReviewModel.Policy.V3_FOCUS);
        assertThat(baseline.policyVersion()).isEqualTo("interview-shadow-v2");
        assertThat(revised.policyVersion()).isEqualTo("interview-shadow-v3");
        assertThat(focus.policyVersion()).isEqualTo("interview-shadow-v3-focus");
        var variants = List.of(baseline, revised, focus);
        assertThat(variants)
                .extracting(EvidenceReviewModel::configurationHash)
                .doesNotHaveDuplicates();
        for (var review : variants) {
            var reply = review.review("test", json.writeValueAsString(candidate));
            assertThat(reply.complete()).isTrue();
            assertThat(candidate.validate(json.readTree(reply.content())).status())
                    .isEqualTo("SUPPORTED");
        }
    }

    @Test
    void directClaimsStillRequireEvidenceFromTheSuppliedWindow() {
        for (String status : List.of("SUPPORTED", "CONTRADICTED")) {
            var verdict =
                    json.createObjectNode().put("status", status).put("reason", "需依据原话核对实作者。");
            var citations = verdict.putArray("citations");
            assertThatThrownBy(() -> candidate.validate(verdict))
                    .isInstanceOf(IllegalArgumentException.class);
            citations.addObject().put("sourceId", "E1").put("quote", "我实现了后台");
            assertThatThrownBy(() -> candidate.validate(verdict))
                    .isInstanceOf(IllegalArgumentException.class);
        }
    }
}
