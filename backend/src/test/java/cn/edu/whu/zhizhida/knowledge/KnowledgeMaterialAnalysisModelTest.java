package cn.edu.whu.zhizhida.knowledge;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatIllegalArgumentException;

import java.util.List;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.json.JsonMapper;

class KnowledgeMaterialAnalysisModelTest {
    private final JsonMapper json = new JsonMapper();
    private final KnowledgeMaterialAnalysisModel.Input input =
            new KnowledgeMaterialAnalysisModel.Input(
                    new KnowledgeMaterialAnalysisModel.Document(
                            "a",
                            1,
                            "方案甲",
                            List.of(
                                    new KnowledgeMaterialAnalysisModel.Excerpt(
                                            "chunk-a", "订单保存后再确认。执行后检查。执行后检查。"))),
                    new KnowledgeMaterialAnalysisModel.Document(
                            "b",
                            2,
                            "方案乙",
                            List.of(
                                    new KnowledgeMaterialAnalysisModel.Excerpt(
                                            "chunk-b", "订单接收时即确认。"))));

    @Test
    void exposesOnlyQuotesFromTheCorrectSideOfTheFrozenPair() {
        var valid = output("chunk-a", "订单保存后再确认。");
        assertThat(KnowledgeMaterialAnalysisModel.validate("pair", input, valid))
                .singleElement()
                .satisfies(
                        finding -> {
                            assertThat(finding.id()).isEqualTo("pair:1");
                            assertThat(finding.left().documentId()).isEqualTo("a");
                            assertThat(finding.right().version()).isEqualTo(2);
                        });
        assertThatIllegalArgumentException()
                .isThrownBy(
                        () ->
                                KnowledgeMaterialAnalysisModel.validate(
                                        "pair", input, output("chunk-b", "订单接收时即确认。")));
        assertThatIllegalArgumentException()
                .isThrownBy(
                        () ->
                                KnowledgeMaterialAnalysisModel.validate(
                                        "pair", input, output("chunk-a", "没有出现的原文")));
        assertThatIllegalArgumentException()
                .isThrownBy(
                        () ->
                                KnowledgeMaterialAnalysisModel.validate(
                                        "pair", input, output("chunk-a", "执行后检查。")));
    }

    private tools.jackson.databind.JsonNode output(String leftChunk, String leftQuote) {
        return json.readTree(
                """
                {"findings":[{"kind":"CONFLICT","clarification":"请说明实际确认时机",
                "left":{"chunkId":"%s","quote":"%s","condition":"订单正常消费"},
                "right":{"chunkId":"chunk-b","quote":"订单接收时即确认。","condition":"订单正常消费"}}]}
                """
                        .formatted(leftChunk, leftQuote));
    }
}
