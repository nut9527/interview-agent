package cn.edu.whu.zhizhida.embedding;

import static org.junit.jupiter.api.Assertions.*;
import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.net.Socket;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.Test;
import tools.jackson.databind.json.JsonMapper;

class EmbeddingServerTest {
    final HttpClient http = HttpClient.newHttpClient();
    final JsonMapper json = new JsonMapper();

    @Test void handlesOpenAiStringAndBatchInputsInOrderWithFixedDimension() throws Exception {
        var calls = new AtomicInteger();
        try (var service = new EmbeddingServer(0, texts -> {
            calls.incrementAndGet();
            return texts.stream().map(text -> { var v = new float[512]; v[0] = text.length(); return v; }).toList();
        })) {
            service.start();
            var response = post(service, "{\"model\":\"bge-small-zh-v1.5-q\",\"input\":[\"缓存\",\"缓存一致性\"],\"dimensions\":512,\"encoding_format\":\"float\"}");
            assertEquals(200, response.statusCode());
            var data = json.readTree(response.body()).path("data");
            assertEquals(2, data.size());
            assertEquals(512, data.get(0).path("embedding").size());
            assertEquals(2, data.get(0).path("embedding").get(0).asInt());
            assertEquals(5, data.get(1).path("embedding").get(0).asInt());
            assertEquals(200, post(service, "{\"model\":\"bge-small-zh-v1.5-q\",\"input\":\"缓存\"}").statusCode());
            assertEquals(2, calls.get());
        }
    }

    @Test void rejectsInvalidProtocolBeforeInferenceAndReportsIdentity() throws Exception {
        try (var service = new EmbeddingServer(0, texts -> { fail("Invalid request reached model"); return List.of(); })) {
            service.start();
            for (String body : List.of("{}", "{", "{\"model\":\"different\",\"input\":\"x\"}",
                    "{\"model\":\"bge-small-zh-v1.5-q\",\"input\":[]}",
                    "{\"model\":\"bge-small-zh-v1.5-q\",\"input\":[1]}",
                    "{\"model\":\"bge-small-zh-v1.5-q\",\"input\":\"x\",\"dimensions\":384}"))
                assertEquals(400, post(service, body).statusCode());
            assertEquals(413, post(service, "x".repeat(128 * 1024 + 1)).statusCode());
            var health = http.send(HttpRequest.newBuilder(uri(service, "/health")).GET().build(), HttpResponse.BodyHandlers.ofString());
            assertEquals(EmbeddingServer.SERVICE, json.readTree(health.body()).path("service").asString());
            var browser = http.send(HttpRequest.newBuilder(uri(service, "/health")).header("Origin", "https://example.com").GET().build(), HttpResponse.BodyHandlers.ofString());
            assertEquals(403, browser.statusCode());
        }
    }

    @Test void readingAnIncompleteBodyDoesNotReserveTheOnlyModelWorker() throws Exception {
        try (var service = new EmbeddingServer(0, texts -> List.of(new float[EmbeddingServer.DIMENSION]))) {
            service.start();
            try (var slow = new Socket("127.0.0.1", service.port())) {
                slow.setSoTimeout(3000);
                var reader = new BufferedReader(new InputStreamReader(slow.getInputStream(), StandardCharsets.US_ASCII));
                String payload = "{\"model\":\"bge-small-zh-v1.5-q\",\"input\":\"cache\"}";
                String headers = "POST /v1/embeddings HTTP/1.1\r\nHost: localhost\r\nExpect: 100-continue\r\n"
                        + "Content-Length: " + payload.length() + "\r\nConnection: close\r\n\r\n";
                slow.getOutputStream().write(headers.getBytes(StandardCharsets.US_ASCII));
                assertTrue(reader.readLine().startsWith("HTTP/1.1 100"));
                while (!reader.readLine().isEmpty()) { /* consume interim headers */ }
                assertEquals(200, post(service,payload).statusCode());
                slow.getOutputStream().write(payload.getBytes(StandardCharsets.US_ASCII));
                assertTrue(reader.readLine().startsWith("HTTP/1.1 200"));
            }
        }
    }

    @Test void limitsQueueTimeWithoutLeakingPermitsOrRunningParallelInferences() throws Exception {
        var started = new CountDownLatch(1);
        var release = new CountDownLatch(1);
        var calls = new AtomicInteger();
        try (var service = new EmbeddingServer(0, texts -> {
            if (calls.incrementAndGet() == 1) {
                started.countDown();
                try {
                    if (!release.await(5, TimeUnit.SECONDS)) throw new IllegalStateException("release timeout");
                } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                    throw new IllegalStateException(e);
                }
            }
            return List.of(new float[EmbeddingServer.DIMENSION]);
        })) {
            service.start();
            String payload = "{\"model\":\"bge-small-zh-v1.5-q\",\"input\":\"缓存\"}";
            var request = HttpRequest.newBuilder(uri(service,"/v1/embeddings"))
                    .POST(HttpRequest.BodyPublishers.ofString(payload)).build();
            var active = http.sendAsync(request, HttpResponse.BodyHandlers.ofString());
            try {
                assertTrue(started.await(3,TimeUnit.SECONDS));
                // 连续超出等待上限后仍应释放名额，不能永久转为拒绝。
                for (int i=0; i<4; i++) {
                    long start = System.nanoTime();
                    assertEquals(503, post(service,payload).statusCode());
                    assertTrue(TimeUnit.NANOSECONDS.toMillis(System.nanoTime()-start) >= 100);
                }
                assertEquals(1,calls.get());
            } finally {
                release.countDown();
            }
            assertEquals(200,active.get(3,TimeUnit.SECONDS).statusCode());
            assertEquals(200,post(service,payload).statusCode());
            assertEquals(2,calls.get());
        }
    }

    private URI uri(EmbeddingServer service, String path) { return URI.create("http://127.0.0.1:" + service.port() + path); }
    private HttpResponse<String> post(EmbeddingServer service, String body) throws Exception {
        return http.send(HttpRequest.newBuilder(uri(service, "/v1/embeddings")).POST(HttpRequest.BodyPublishers.ofString(body)).build(), HttpResponse.BodyHandlers.ofString());
    }
}
