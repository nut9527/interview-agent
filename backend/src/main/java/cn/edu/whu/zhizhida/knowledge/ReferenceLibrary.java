package cn.edu.whu.zhizhida.knowledge;

import cn.edu.whu.zhizhida.common.ResourceNotFoundException;
import cn.edu.whu.zhizhida.knowledge.api.KnowledgeImport;
import java.io.IOException;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.util.HashSet;
import java.util.List;
import org.springframework.core.io.ClassPathResource;
import org.springframework.stereotype.Service;
import tools.jackson.databind.json.JsonMapper;

/** 仅从应用打包的公共清单读取。用户核对后的修改保存在个人库，不会写回清单。 */
@Service
public class ReferenceLibrary {
    public record Summary(
            String id, String title, String topic, String sourceName, String sourceLabel) {}

    record Entry(
            String id,
            String title,
            String topic,
            String sourceName,
            String sourceLabel,
            String resource,
            String url,
            String summary,
            List<String> terms,
            String referenceTitle) {
        Entry {
            terms = terms == null ? List.of() : List.copyOf(terms);
            if (id == null
                    || !id.matches("[a-z0-9][a-z0-9-]{0,79}")
                    || id.matches("global-[0-9a-f]{64}")
                    || !validText(title, 160)
                    || !validText(topic, 64)
                    || !validText(sourceLabel, 255)
                    || !validText(sourceName, 255)
                    || !sourceName.matches("(?i)[^/\\\\]+\\.(md|markdown|txt)")
                    || (resource != null
                            && !resource.matches("([a-zA-Z0-9_-]+/)+[a-zA-Z0-9_-]+\\.(md|txt)"))) {
                throw new IllegalArgumentException("Invalid public document: " + id);
            }
            if (url != null) {
                URI uri = URI.create(url);
                if (!validText(url, 512)
                        || !"https".equals(uri.getScheme())
                        || uri.getHost() == null
                        || uri.getRawUserInfo() != null
                        || !validText(summary, 600)
                        || !validText(referenceTitle, 160)
                        || terms.isEmpty()
                        || terms.size() > 16
                        || terms.stream().anyMatch(term -> !validText(term, 64))) {
                    throw new IllegalArgumentException("Invalid public reference: " + id);
                }
            } else if (resource == null
                    || summary != null
                    || referenceTitle != null
                    || !terms.isEmpty()) {
                throw new IllegalArgumentException("Incomplete public reference: " + id);
            }
        }

        private static boolean validText(String text, int limit) {
            return text != null
                    && !text.isBlank()
                    && text.length() <= limit
                    && text.chars().noneMatch(Character::isISOControl);
        }
    }

    private final List<Entry> entries;
    private GlobalLibraryStore global;

    @org.springframework.beans.factory.annotation.Autowired(required = false)
    void attachGlobal(GlobalLibraryStore store) {
        global = store;
    }

    public ReferenceLibrary() throws IOException {
        try (var input = new ClassPathResource("reference-library/catalog.json").getInputStream()) {
            entries = List.of(new JsonMapper().readValue(input, Entry[].class));
        }
        var ids = new HashSet<String>();
        var urls = new HashSet<String>();
        var resources = new HashSet<String>();
        for (var entry : entries) {
            if (!ids.add(entry.id())
                    || (entry.url() != null && !urls.add(entry.url()))
                    || (entry.resource() != null && !resources.add(entry.resource()))) {
                throw new IOException("Duplicate public document: " + entry.id());
            }
        }
    }

    List<Entry> entries() {
        return entries;
    }

    String content(Entry entry) throws IOException {
        // 只有阅读摘要的来源直接使用清单中的正文，不联网抓取页面。
        if (entry.resource() == null) return entry.summary();
        return new ClassPathResource("reference-library/" + entry.resource())
                .getContentAsString(StandardCharsets.UTF_8);
    }

    public List<Summary> list() {
        var seeds =
                entries.stream()
                        .map(
                                e ->
                                        new Summary(
                                                e.id(),
                                                e.title(),
                                                e.topic(),
                                                e.sourceName(),
                                                e.sourceLabel()))
                        .toList();
        if (global == null) return seeds;
        return java.util.stream.Stream.concat(seeds.stream(), global.localList().stream()).toList();
    }

    public KnowledgeImport preview(String id) throws IOException {
        if (global != null && id.matches("global-[0-9a-f]{64}"))
            return global.preview(id.substring(7))
                    .orElseThrow(() -> new ResourceNotFoundException("全局资料不存在"));
        var entry =
                entries.stream()
                        .filter(item -> item.id().equals(id))
                        .findFirst()
                        .orElseThrow(() -> new ResourceNotFoundException("参考资料不存在"));
        return new KnowledgeImport(entry.title(), entry.sourceName(), content(entry), List.of());
    }
}
