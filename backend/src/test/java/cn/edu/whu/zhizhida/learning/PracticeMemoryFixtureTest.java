package cn.edu.whu.zhizhida.learning;

import static cn.edu.whu.zhizhida.learning.PracticeMemoryLiveIT.history;
import static org.assertj.core.api.Assertions.assertThat;

import java.util.List;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.node.JsonNodeFactory;

class PracticeMemoryFixtureTest {
    @Test
    void counterfactualsShareCurrentInputButReverseTheHistoricalRisk() {
        var cases = PracticeMemoryLiveIT.CONTRAST;
        for (var pair : List.of(List.of("f01", "f02"), List.of("f03", "f04"))) {
            var after = cases.get(pair.getFirst());
            var before = cases.get(pair.getLast());
            assertThat(after.question()).isEqualTo(before.question());
            assertThat(after.answer()).isEqualTo(before.answer());
            assertThat(after.later()).contains("先提交");
            assertThat(before.later()).contains("先确认");
            assertThat(history(pair.getFirst(), "current").later()).isEqualTo("AFTER");
            assertThat(history(pair.getLast(), "current").later()).isEqualTo("BEFORE");
        }
        assertThat(history("f01", "current").before()).isEqualTo("UNKNOWN");
        assertThat(history("f02", "current").before()).isEqualTo("UNKNOWN");
        assertThat(history("f03", "current").before()).isEqualTo("BEFORE");
        assertThat(history("f04", "current").before()).isEqualTo("AFTER");
        assertThat(history("f05", "current").role()).isNotEqualTo("current");
        assertThat(history("f06", "current").linked()).isFalse();
    }

    @Test
    void baselineRemovesOnlyTheActionHint() {
        var manifest = JsonNodeFactory.instance.objectNode().put("historySamples", 20);
        manifest.putObject("pairedLookup").put("competencyId", "storage").put("limit", 2);
        PracticeMemoryLiveIT.removeLookupHint("FINAL", manifest);
        assertThat(manifest.has("pairedLookup")).isTrue();
        PracticeMemoryLiveIT.removeLookupHint("ACTION", manifest);
        assertThat(manifest)
                .isEqualTo(JsonNodeFactory.instance.objectNode().put("historySamples", 20));
    }
}
