package cn.edu.whu.zhizhida.knowledge;

import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.util.Map;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.Executors;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import org.slf4j.LoggerFactory;
import tools.jackson.core.JacksonException;
import tools.jackson.core.StreamReadFeature;
import tools.jackson.databind.DeserializationFeature;
import tools.jackson.databind.json.JsonMapper;

/** MCP 内部只读端口。独立线程池不占用业务 HTTP 线程，不处理账号、会话或任意文档 ID。 */
final class PublicRagServer implements AutoCloseable {
    private static final JsonMapper JSON =
            JsonMapper.builder()
                    .enable(StreamReadFeature.STRICT_DUPLICATE_DETECTION)
                    .enable(DeserializationFeature.FAIL_ON_TRAILING_TOKENS)
                    .build();
    private final HttpServer server;
    private final PublicQueries search;
    private final ThreadPoolExecutor http =
            new ThreadPoolExecutor(
                    4,
                    4,
                    0,
                    TimeUnit.SECONDS,
                    new ArrayBlockingQueue<>(16),
                    Thread.ofPlatform().daemon().name("public-rag-http-", 0).factory(),
                    new ThreadPoolExecutor.AbortPolicy());
    private final java.util.concurrent.ScheduledExecutorService warmup =
            Executors.newSingleThreadScheduledExecutor(
                    Thread.ofPlatform().daemon().name("public-rag-index").factory());

    PublicRagServer(String host, int port, PublicQueries search) throws IOException {
        this.search = search;
        server = HttpServer.create(new InetSocketAddress(host, port), 32);
        server.setExecutor(http);
        server.createContext("/", this::handle);
    }

    int port() {
        return server.getAddress().getPort();
    }

    public void start() {
        server.start();
        if (search.needsIndex()) warmup.execute(this::build);
    }

    private void build() {
        try {
            search.buildIndex();
        } catch (RuntimeException failure) {
            if (!warmup.isShutdown()) {
                LoggerFactory.getLogger(PublicRagServer.class)
                        .warn(
                                "Public RAG index unavailable ({}), serving BM25F and retrying in 30s",
                                failure.getClass().getSimpleName());
                warmup.schedule(this::build, 30, TimeUnit.SECONDS);
            }
        }
    }

    private void handle(HttpExchange exchange) throws IOException {
        try (exchange) {
            String target = exchange.getRequestURI().toString();
            var headers = exchange.getRequestHeaders();
            if (headers.containsKey("Origin")
                    || headers.containsKey("Authorization")
                    || headers.containsKey("Cookie")) {
                exchange.sendResponseHeaders(403, -1);
            } else if ("/health".equals(target) && "GET".equals(exchange.getRequestMethod())) {
                reply(exchange, 200, search.health());
            } else if (!"/internal/public-rag/search".equals(target)) {
                exchange.sendResponseHeaders(404, -1);
            } else if (!"POST".equals(exchange.getRequestMethod())) {
                exchange.sendResponseHeaders(405, -1);
            } else if (!"application/json"
                    .equalsIgnoreCase(
                            String.valueOf(headers.getFirst("Content-Type"))
                                    .split(";", 2)[0]
                                    .strip())) {
                exchange.sendResponseHeaders(415, -1);
            } else {
                query(exchange);
            }
        }
    }

    private void query(HttpExchange exchange) throws IOException {
        byte[] body = exchange.getRequestBody().readNBytes(4097);
        if (body.length > 4096) {
            exchange.sendResponseHeaders(413, -1);
            return;
        }
        try {
            var input = JSON.readTree(body);
            if (!input.isObject()
                    || input.size() != 2
                    || !input.path("query").isString()
                    || !input.path("topK").isInt()) {
                throw new IllegalArgumentException("Invalid parameters");
            }
            var result = search.search(input.path("query").asString(), input.path("topK").asInt());
            reply(exchange, 200, result);
        } catch (JacksonException | IllegalArgumentException invalid) {
            reply(exchange, 400, Map.of("error", "Invalid public reference request"));
        } catch (RuntimeException unavailable) {
            reply(exchange, 503, Map.of("error", "Public reference unavailable"));
        }
    }

    private void reply(HttpExchange exchange, int status, Object result) throws IOException {
        byte[] bytes = JSON.writeValueAsBytes(result);
        exchange.getResponseHeaders().set("Content-Type", "application/json");
        exchange.sendResponseHeaders(status, bytes.length);
        exchange.getResponseBody().write(bytes);
    }

    @Override
    public void close() {
        server.stop(0);
        warmup.shutdownNow();
        http.shutdownNow();
        search.close();
    }
}
