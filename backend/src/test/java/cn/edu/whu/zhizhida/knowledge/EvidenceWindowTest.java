package cn.edu.whu.zhizhida.knowledge;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import java.util.List;
import org.junit.jupiter.api.Test;

class EvidenceWindowTest {
    @Test
    void paysForSeparatorsAndOnlyUsesOrderedContiguousRawText() {
        var source = List.of("图书。".repeat(60), "目录。\n为什么要校验？\n原子写入😀。", "原子写入与恢复。".repeat(80));
        var selected = EvidenceWindow.pack("如何原子写入", source, 1000);
        assertThat(selected.slices())
                .extracting(EvidenceWindow.Slice::index)
                .containsExactly(0, 1, 2);
        var visible =
                selected.slices().stream()
                        .map(s -> source.get(s.index()).substring(s.start(), s.end()))
                        .toList();
        assertThat(visible.get(1)).isEqualTo(source.get(1));
        assertThat(selected.tokens())
                .isEqualTo(TokenBudgetContext.count(visible))
                .isLessThanOrEqualTo(1000);
    }

    @Test
    void retrievesLateFactAndKeepsAdjacentExplanationWithoutDiscardingLowerRanks() {
        String intro = "与问题无关的说明。\n".repeat(100);
        String answer = "幂等键为回执编号。重复请求返回首次结果。";
        var input = List.of(intro + answer, "此规则适用于退款。");
        var packed = EvidenceWindow.pack("幂等键", input, 240);
        assertThat(packed.slices()).hasSize(2);
        var first = packed.slices().getFirst();
        assertThat(first.start()).isPositive();
        assertThat(input.getFirst().substring(first.start(), first.end())).endsWith(answer);
        assertThat(TokenBudgetContext.pack(input, 240).getFirst().parts().getFirst())
                .doesNotContain(answer);
    }

    @Test
    void splitsUnpunctuatedUnicodeOnlyBetweenCodePointsAndHonorsHardLimit() {
        String raw = "𠮷😀abc汉字".repeat(180) + "目标关键词";
        for (int budget : new int[] {0, 1, 4, 15, 65, 200, 1000, 2000, 4000}) {
            var window = EvidenceWindow.pack("关键词", List.of(raw), budget);
            assertThat(window.tokens()).isLessThanOrEqualTo(budget);
            for (var slice : window.slices()) {
                assertThat(Character.isLowSurrogate(raw.charAt(slice.start()))).isFalse();
                assertThat(Character.isHighSurrogate(raw.charAt(slice.end() - 1))).isFalse();
                if (budget >= 65)
                    assertThat(raw.substring(slice.start(), slice.end())).contains("关键词");
            }
        }
    }

    @Test
    void rejectsNegativeBudgetsAndReturnsNothingForEmptyInput() {
        assertThatThrownBy(() -> EvidenceWindow.pack("q", List.of("x"), -1))
                .isInstanceOf(IllegalArgumentException.class);
        assertThat(EvidenceWindow.pack("q", List.of(), 20).slices()).isEmpty();
        assertThat(EvidenceWindow.pack("q", List.of("   \n"), 2000).tokens()).isZero();
    }
}
