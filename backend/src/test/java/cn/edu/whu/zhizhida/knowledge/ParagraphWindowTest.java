package cn.edu.whu.zhizhida.knowledge;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import java.util.List;
import org.junit.jupiter.api.Test;

class ParagraphWindowTest {
    private static final String FENCE = "~~~java\n" + "int n = 300;\n".repeat(90) + "~~~\n";

    @Test
    void reclaimsRoomForASecondPassageWithoutMakingSyntheticQuotes() {
        String pre = "原始约束。\n";
        String post = "适用条件。";
        var input = List.of(pre + FENCE + post, "补充依据。");
        for (boolean preserve : List.of(false, true)) {
            var packed = ParagraphWindow.pack("适用条件是什么", input, 64, preserve);
            assertThat(packed.slices())
                    .extracting(EvidenceWindow.Slice::index)
                    .containsExactly(0, 0, 1);
            var parts =
                    packed.slices().stream()
                            .map(s -> input.get(s.index()).substring(s.start(), s.end()))
                            .toList();
            assertThat(parts).containsExactly(pre, post, input.getLast());
            assertThat(packed.tokens())
                    .isEqualTo(TokenBudgetContext.count(parts))
                    .isLessThanOrEqualTo(64);
        }
    }

    @Test
    void codeRequestsAndCodeOnlyBlocksKeepTheOriginal() {
        var mixed = "示例\n" + FENCE + "后文\n";
        for (boolean preserve : List.of(false, true)) {
            var packed = ParagraphWindow.pack("请给出示例代码", List.of(mixed), 2000, preserve);
            assertThat(packed.slices())
                    .containsExactly(new EvidenceWindow.Slice(0, 0, mixed.length()));
            assertThat(ParagraphWindow.pack("限制", List.of(FENCE), 2000, preserve).slices())
                    .containsExactly(new EvidenceWindow.Slice(0, 0, FENCE.length()));
        }
    }

    @Test
    void preservesUnclosedFencesAndDoesNotJoinAcrossMissingContent() {
        String body = "a\n~~~json\nb\n" + (char) 96 + (char) 96 + (char) 96 + "\n";
        assertThat(ParagraphWindow.pack("x", List.of(body), 1000, true).slices())
                .containsExactly(new EvidenceWindow.Slice(0, 0, body.length()));
    }

    @Test
    void wholeParagraphCanOutweighUnrelatedIntroWhileTheFinalLimitIsHard() {
        String intro = "完全无关的背景信息。".repeat(60);
        String point = "幂等条件是同一个流水号，金额冲突必须人工处理。";
        String raw = intro + "\n\n" + point;
        var s = ParagraphWindow.pack("幂等条件", List.of(raw), 1000).slices().getFirst();
        assertThat(raw.substring(s.start(), s.end())).isEqualTo(point);
        for (int budget : new int[] {0, 1, 13, 127, 1000, 2000, 4000}) {
            var input = List.of("😀" + raw.repeat(5), FENCE, raw);
            for (boolean preserve : List.of(false, true)) {
                var packed = ParagraphWindow.pack("幂等", input, budget, preserve);
                var parts =
                        packed.slices().stream()
                                .map(r -> input.get(r.index()).substring(r.start(), r.end()))
                                .toList();
                assertThat(TokenBudgetContext.count(parts))
                        .isEqualTo(packed.tokens())
                        .isLessThanOrEqualTo(budget);
            }
        }
        assertThatThrownBy(() -> ParagraphWindow.pack("q", List.of(), -1))
                .isInstanceOf(IllegalArgumentException.class);
    }
}
