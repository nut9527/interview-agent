package cn.edu.whu.zhizhida.ai;

import static org.assertj.core.api.Assertions.*;

import cn.edu.whu.zhizhida.ai.api.KnowledgeVectors.Fragment;
import cn.edu.whu.zhizhida.ai.api.KnowledgeVectors.Scope;
import dev.langchain4j.data.embedding.Embedding;
import dev.langchain4j.data.segment.TextSegment;
import dev.langchain4j.model.embedding.EmbeddingModel;
import dev.langchain4j.model.output.Response;
import java.util.ArrayList;
import java.util.List;
import java.util.UUID;
import java.util.stream.IntStream;
import javax.sql.DataSource;

/** 仅由隔离的 Docker 探针调用。合成向量用于重现第二批中断和验证过滤，语义检索另用真实 BGE。 */
public final class PgGlobalVectorsProbe {
    public static void verify(DataSource data) {
        var batches = new ArrayList<Integer>();
        var unit = new float[512];
        unit[0] = 1;
        var embedding = Embedding.from(unit);
        var fake =
                new EmbeddingModel() {
                    @Override
                    public Response<List<Embedding>> embedAll(List<TextSegment> segments) {
                        batches.add(segments.size());
                        if (batches.size() == 2)
                            throw new IllegalStateException("probe interruption");
                        return Response.from(segments.stream().map(s -> embedding).toList());
                    }

                    @Override
                    public Response<Embedding> embed(String text) {
                        return Response.from(embedding);
                    }
                };
        var index = new PgGlobalVectors(fake, data, "probe", 512, 0.55);
        var reopened = new PgGlobalVectors(fake, data, "probe", 512, 0.55);
        var upgraded = new PgGlobalVectors(fake, data, "probe-v2", 512, 0.55);
        String id = "global:docker-probe-" + UUID.randomUUID();
        var one = new Scope(id, 1, "sha");
        var scopes =
                new ArrayList<>(
                        IntStream.range(1, 1001)
                                .mapToObj(i -> new Scope(id + "-" + i, 1, "sha"))
                                .toList());
        scopes.add(one);
        var fragments =
                IntStream.range(0, 17).mapToObj(i -> new Fragment("p" + i, "text" + i)).toList();
        try {
            assertThatThrownBy(() -> index.index(one, fragments)).hasMessage("probe interruption");
            assertThat(reopened.published(scopes)).isEmpty();
            assertThat(reopened.search(scopes, "test", 30)).isEmpty();
            reopened.index(one, fragments);
            index.index(one, fragments);
            assertThat(batches).containsExactly(16, 1, 1);
            assertThat(reopened.published(scopes)).containsExactly(id);
            assertThat(reopened.search(scopes, "test", 30)).hasSize(17);
            assertThat(
                            reopened.search(
                                    List.of(new Scope(id, 2, "sha"), new Scope(id, 1, "other")),
                                    "test",
                                    30))
                    .isEmpty();
            assertThat(upgraded.published(scopes)).isEmpty();
            assertThat(upgraded.search(scopes, "test", 30)).isEmpty();
            upgraded.index(one, fragments);
            index.remove(one, index.fingerprint());
            assertThat(index.search(scopes, "test", 30)).isEmpty();
            assertThat(upgraded.search(scopes, "test", 30)).hasSize(17);
            System.out.println(
                    "Global pgvector: resumed 16+1, restarted, 1001 scopes, generation isolation OK");
        } finally {
            index.remove(one, index.fingerprint());
            upgraded.remove(one, upgraded.fingerprint());
        }
    }

    private PgGlobalVectorsProbe() {}
}
