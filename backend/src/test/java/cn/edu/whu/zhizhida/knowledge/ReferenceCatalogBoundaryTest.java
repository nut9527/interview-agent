package cn.edu.whu.zhizhida.knowledge;

import static org.assertj.core.api.Assertions.*;

import java.util.Collections;
import java.util.List;
import org.junit.jupiter.api.Test;

class ReferenceCatalogBoundaryTest {
    private static final String LINK = "https://example.org/guide";
    private final List<String> terms = List.of("入库");

    ReferenceLibrary.Entry link(String url, String summary, List<String> tags, String display) {
        return new ReferenceLibrary.Entry(
                "seed", "索引", "知识库", "guide.md", "公开文档", null, url, summary, tags, display);
    }

    @Test
    void externalEntriesRequireCompleteAndSafeMetadata() {
        assertThat(link(LINK, "摘要", terms, "标题").terms()).containsExactly("入库");
        for (String url :
                List.of(
                        "http://example.org",
                        "https:/no-host",
                        "https://reader@example.org/",
                        LINK + "a".repeat(512)))
            assertThatIllegalArgumentException().isThrownBy(() -> link(url, "摘要", terms, "标题"));
        assertThatIllegalArgumentException().isThrownBy(() -> link(LINK, null, terms, "标题"));
        assertThatIllegalArgumentException().isThrownBy(() -> link(LINK, "摘要", terms, " "));
        assertThatIllegalArgumentException().isThrownBy(() -> link(LINK, "摘要", null, "标题"));
        assertThatIllegalArgumentException()
                .isThrownBy(() -> link(LINK, "摘要", Collections.nCopies(17, "词"), "标题"));
        assertThatIllegalArgumentException()
                .isThrownBy(() -> link(LINK, "摘要", List.of("词", "a\nb"), "标题"));
    }

    @Test
    void bundledResourcesCannotMixLocalPathsAndExternalMetadata() {
        var valid =
                new ReferenceLibrary.Entry(
                        "seed",
                        "索引",
                        "知识库",
                        "guide.md",
                        "来源",
                        "docs/guide.md",
                        null,
                        null,
                        null,
                        null);
        assertThat(valid.terms()).isEmpty();
        assertThatIllegalArgumentException().isThrownBy(() -> link(null, null, null, null));
        for (String[] bad :
                new String[][] {
                    {null, "标题", "主题", "a.md", "来源", "docs/a.md"},
                    {"global-" + "1".repeat(64), "标题", "主题", "a.md", "来源", "docs/a.md"},
                    {"doc", "", "主题", "a.md", "来源", "docs/a.md"},
                    {"doc", "标题", "x".repeat(65), "a.md", "来源", "docs/a.md"},
                    {"doc", "标题", "主题", null, "来源", "docs/a.md"},
                    {"doc", "标题", "主题", "../b.md", "来源", "docs/a.md"},
                    {"doc", "标题", "主题", "a.md", null, "docs/a.md"},
                    {"doc", "标题", "主题", "a.md", "来源", "../a.md"}
                })
            assertThatIllegalArgumentException()
                    .isThrownBy(
                            () ->
                                    new ReferenceLibrary.Entry(
                                            bad[0], bad[1], bad[2], bad[3], bad[4], bad[5], null,
                                            null, null, null));
        assertThatIllegalArgumentException().isThrownBy(() -> local("摘要", null, null));
        assertThatIllegalArgumentException().isThrownBy(() -> local(null, "链接", null));
        assertThatIllegalArgumentException().isThrownBy(() -> local(null, null, terms));
    }

    void local(String summary, String display, List<String> tags) {
        new ReferenceLibrary.Entry(
                "seed",
                "索引",
                "知识库",
                "guide.md",
                "来源",
                "docs/guide.md",
                null,
                summary,
                tags,
                display);
    }
}
