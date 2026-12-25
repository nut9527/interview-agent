package cn.edu.whu.zhizhida.ai;

import static org.assertj.core.api.Assertions.assertThat;

import com.sun.net.httpserver.HttpServer;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.atomic.AtomicInteger;
import tools.jackson.databind.json.JsonMapper;

/** 为 MCP 客户端及持久化集成测试提供合成 Streamable HTTP 服务。 */
public final class McpReferenceFixture implements AutoCloseable {
    private final HttpServer server;
    private volatile boolean additionalProperties;
    public final AtomicInteger calls = new AtomicInteger();

    public McpReferenceFixture() {
        this(false);
    }

    static McpReferenceFixture strict() {
        return new McpReferenceFixture(true);
    }

    private McpReferenceFixture(boolean strict) {
        try {
            server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        } catch (java.io.IOException ex) {
            throw new IllegalStateException(ex);
        }
        var json = new JsonMapper();
        server.createContext(
                "/mcp",
                exchange -> {
                    if (!exchange.getRequestMethod().equals("POST")) {
                        exchange.sendResponseHeaders(405, -1);
                        exchange.close();
                        return;
                    }
                    var request = json.readTree(exchange.getRequestBody().readAllBytes());
                    if (!request.has("id")) {
                        exchange.sendResponseHeaders(202, -1);
                        exchange.close();
                        return;
                    }
                    var response = json.createObjectNode().put("jsonrpc", "2.0");
                    response.set("id", request.get("id"));
                    var result = response.putObject("result");
                    switch (request.path("method").asString()) {
                        case "initialize" -> {
                            result.put("protocolVersion", "2025-06-18");
                            result.putObject("capabilities").putObject("tools");
                            result.putObject("serverInfo")
                                    .put("name", "synthetic-reference")
                                    .put("version", "1");
                        }
                        case "tools/list" -> {
                            var tool =
                                    result.putArray("tools")
                                            .addObject()
                                            .put("name", "reference_search")
                                            .put("description", "fixture");
                            tool.set(
                                    "inputSchema",
                                    json.readTree(
                                            "{\"type\":\"object\",\"properties\":{\"query\":{\"type\":\"string\"},\"topK\":{\"type\":\"integer\"}},\"required\":[\"query\",\"topK\"],\"additionalProperties\":false}"));
                            if (additionalProperties)
                                ((tools.jackson.databind.node.ObjectNode) tool.path("inputSchema"))
                                        .put("additionalProperties", true);
                        }
                        case "tools/call" -> {
                            calls.incrementAndGet();
                            if (strict)
                                assertThat(request.at("/params/name").asString())
                                        .isEqualTo("reference_search");
                            result.put("isError", false)
                                    .putArray("content")
                                    .addObject()
                                    .put("type", "text")
                                    .put("text", "合成缓存参考");
                        }
                        default -> {
                            if (strict) throw new AssertionError("Unexpected MCP method");
                            response.remove("result");
                            response.putObject("error")
                                    .put("code", -32601)
                                    .put("message", "Unknown method");
                        }
                    }
                    var bytes = response.toString().getBytes(StandardCharsets.UTF_8);
                    exchange.getResponseHeaders().set("Content-Type", "application/json");
                    exchange.sendResponseHeaders(200, bytes.length);
                    exchange.getResponseBody().write(bytes);
                    exchange.close();
                });
        server.start();
    }

    void allowAdditionalProperties() {
        additionalProperties = true;
    }

    public String url() {
        return "http://127.0.0.1:" + server.getAddress().getPort() + "/mcp";
    }

    public void close() {
        server.stop(0);
    }
}
