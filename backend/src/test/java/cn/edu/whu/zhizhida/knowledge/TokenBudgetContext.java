package cn.edu.whu.zhizhida.knowledge;

import com.knuddels.jtokkit.Encodings;
import com.knuddels.jtokkit.api.Encoding;
import com.knuddels.jtokkit.api.EncodingType;
import com.knuddels.jtokkit.api.IntArrayList;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;

/** 离线评测只计检索正文及块间分隔符，按排名截取同一条 CL100K 令牌流。 */
final class TokenBudgetContext {
    private static final String SEPARATOR = "\n\n";
    private static final Encoding ENCODING =
            Encodings.newLazyEncodingRegistry().getEncoding(EncodingType.CL100K_BASE);

    record Packed(int tokens, List<String> parts, boolean truncated, boolean exhausted) {}

    static int count(List<String> bodies) {
        return ENCODING.countTokensOrdinary(String.join(SEPARATOR, bodies));
    }

    static List<Packed> pack(List<String> rankedBodies, int... budgets) {
        if (budgets.length == 0) return List.of();
        if (Arrays.stream(budgets).anyMatch(b -> b < 0)) {
            throw new IllegalArgumentException("Negative token budget");
        }
        String text = String.join(SEPARATOR, rankedBodies);
        int max = Arrays.stream(budgets).max().orElseThrow();
        var encoded = ENCODING.encodeOrdinary(text, max);
        var ids = encoded.getTokens();
        var results = new ArrayList<Packed>(budgets.length);
        for (int budget : budgets) {
            if (!encoded.isTruncated() && ids.size() <= budget) {
                results.add(new Packed(ids.size(), List.copyOf(rankedBodies), false, true));
            } else {
                results.add(prefix(rankedBodies, text, ids, budget));
            }
        }
        return List.copyOf(results);
    }

    private static Packed prefix(List<String> bodies, String text, IntArrayList ids, int budget) {
        // BPE 可能拆开 UTF-8 字符。只接受能还原为原文的完整令牌前缀。
        for (int n = Math.min(ids.size(), budget); n > 0; n--) {
            var tokens = new IntArrayList(n);
            for (int i = 0; i < n; i++) tokens.add(ids.get(i));
            String decoded = ENCODING.decode(tokens);
            if (!text.startsWith(decoded)) continue;

            // 按原始块长度定位，块内也可能有空行。没有下块正文时不保留末尾分隔符。
            var parts = new ArrayList<String>();
            int remaining = decoded.length();
            boolean truncated = false;
            for (String body : bodies) {
                if (remaining <= 0) break;
                if (remaining < body.length()) {
                    parts.add(body.substring(0, remaining));
                    truncated = true;
                    break;
                }
                parts.add(body);
                remaining -= body.length() + SEPARATOR.length();
            }
            int actual = count(parts);
            if (actual <= budget) return new Packed(actual, List.copyOf(parts), truncated, false);
        }
        return new Packed(0, List.of(), false, false);
    }

    private TokenBudgetContext() {}
}
