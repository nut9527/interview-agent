package cn.edu.whu.zhizhida.ai;

import static org.assertj.core.api.Assertions.*;

import org.junit.jupiter.api.Test;

class LangChain4jReferenceTest {
    @Test
    void discoversOnlyPinnedSchemaAndExecutesOneReadOnlyCall() throws Exception {
        try (var server = McpReferenceFixture.strict();
                var client = new LangChain4jReferenceClient(server.url())) {
            assertThat(client.search("缓存", 1)).contains("合成缓存参考");
            assertThat(server.calls).hasValue(1);
            assertThatThrownBy(() -> client.search("x", 4)).hasMessageContaining("TOOL_ARGUMENTS");
            server.allowAdditionalProperties();
            assertThatThrownBy(() -> client.search("缓存", 1))
                    .hasMessageContaining("MCP_CATALOG_CHANGED");
            assertThat(server.calls).hasValue(1);
        }
    }

    @Test
    void refusesRemoteEndpointsBeforeConnecting() {
        assertThatThrownBy(() -> new LangChain4jReferenceClient("https://example.com/mcp"))
                .isInstanceOf(IllegalArgumentException.class);
    }
}
