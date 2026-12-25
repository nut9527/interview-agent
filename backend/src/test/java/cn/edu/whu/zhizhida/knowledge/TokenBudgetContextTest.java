package cn.edu.whu.zhizhida.knowledge;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import cn.edu.whu.zhizhida.knowledge.TokenBudgetContext.Packed;
import com.knuddels.jtokkit.Encodings;
import com.knuddels.jtokkit.api.Encoding;
import com.knuddels.jtokkit.api.EncodingType;
import java.util.List;
import org.junit.jupiter.api.Test;

class TokenBudgetContextTest {
    private static final Encoding ENCODING =
            Encodings.newLazyEncodingRegistry().getEncoding(EncodingType.CL100K_BASE);

    @Test
    void exactFitCountsSeparatorsAndKeepsBudgetOrder() {
        var bodies = List.of("alpha", "beta");
        var first = new Packed(1, List.of("alpha"), false, false);
        var both = new Packed(3, bodies, false, true);
        assertThat(TokenBudgetContext.pack(bodies, 3, 1, 2, 0, 4, 1))
                .containsExactly(
                        both, first, first, new Packed(0, List.of(), false, false), both, first);
    }

    @Test
    void cutsOnlyTheLastBodyAndDoesNotCreditHiddenEvidence() {
        String first = "first\n\nparagraph";
        String quote = "alpha beta gamma";
        int budget = ENCODING.countTokensOrdinary(first + "\n\nalpha beta");
        var packed = TokenBudgetContext.pack(List.of(first, quote, "later"), budget).getFirst();
        assertThat(packed).isEqualTo(new Packed(budget, List.of(first, "alpha beta"), true, false));
        assertThat(String.join("\n\n", packed.parts())).doesNotContain(quote);
    }

    @Test
    void incompleteEmojiCannotBeReplacedOrSkippedForALaterHit() {
        String emoji = "🚀";
        int cost = ENCODING.countTokensOrdinary(emoji);
        assertThat(cost).isGreaterThan(1);
        assertThat(TokenBudgetContext.pack(List.of(emoji, "a"), cost - 1, cost))
                .containsExactly(
                        new Packed(0, List.of(), false, false),
                        new Packed(cost, List.of(emoji), false, false));
    }

    @Test
    void multipleBudgetsMatchUnicodeSafePrefixesOfTheSameLongBody() {
        String body = "检索证据🚀，逐字核对中文引文。".repeat(500);
        int[] budgets = {1000, 2000, 4000};
        var results = TokenBudgetContext.pack(List.of(body, "later"), budgets);
        for (int i = 0; i < budgets.length; i++) {
            int budget = budgets[i];
            var packed = results.get(i);
            String visible = ENCODING.decode(ENCODING.encodeOrdinary(body, budget).getTokens());
            assertThat(body).startsWith(visible);
            assertThat(packed.parts()).containsExactly(visible);
            assertThat(packed.tokens())
                    .isEqualTo(ENCODING.countTokensOrdinary(visible))
                    .isLessThanOrEqualTo(budget);
            assertThat(packed.truncated()).isTrue();
            assertThat(packed.exhausted()).isFalse();
        }
    }

    @Test
    void exhaustedMeansNoRemainingCandidatesEvenAtZeroBudget() {
        var empty = new Packed(0, List.of(), false, true);
        assertThat(TokenBudgetContext.pack(List.of(), 0, 1000)).containsExactly(empty, empty);
        assertThat(TokenBudgetContext.pack(List.of("a"))).isEmpty();
        assertThatThrownBy(() -> TokenBudgetContext.pack(List.of("a"), -1))
                .isInstanceOf(IllegalArgumentException.class);
    }
}
