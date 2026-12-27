package cn.edu.whu.zhizhida.middleware;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.fail;

import cn.edu.whu.zhizhida.IntegrationTestBase;
import cn.edu.whu.zhizhida.TestDatabaseGuard;
import cn.edu.whu.zhizhida.ZhizhidaApplication;
import cn.edu.whu.zhizhida.interview.api.QuestionCatalog;
import cn.edu.whu.zhizhida.interview.execution.RunDispatchOutbox;
import cn.edu.whu.zhizhida.messaging.RocketTransport;
import io.micrometer.core.instrument.MeterRegistry;
import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import org.junit.jupiter.api.Nested;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.boot.builder.SpringApplicationBuilder;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.server.LocalServerPort;
import org.springframework.data.redis.connection.RedisStandaloneConfiguration;
import org.springframework.data.redis.connection.lettuce.LettuceConnectionFactory;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.test.annotation.DirtiesContext;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.json.JsonMapper;

/** 同一套真实 HTTP、账号与统计夹具，分别验证进程重启、拆分负载和消费者恢复。 */
@EnabledIfEnvironmentVariable(named = "RUN_MIDDLEWARE_TESTS", matches = "true")
class SplitRuntimeIT {
    final JsonMapper json = new JsonMapper();
    final HttpClient client = HttpClient.newHttpClient();

    @org.junit.jupiter.api.AfterEach
    void closeClient() {
        client.close();
    }

    final String namespace = "zhizhida.test.split." + UUID.randomUUID();

    @TempDir(cleanup = org.junit.jupiter.api.io.CleanupMode.ON_SUCCESS)
    Path directory;

    public static class Node {
        public static void main(String[] args) throws IOException {
            var context =
                    new SpringApplicationBuilder(ZhizhidaApplication.class)
                            .initializers(new TestDatabaseGuard())
                            .run(args);
            Files.writeString(
                    Path.of(System.getProperty("test.port.file")),
                    context.getEnvironment().getRequiredProperty("local.server.port") + "\n");
        }
    }

    record NodeProcess(Process process, int port) implements AutoCloseable {
        public void close() throws Exception {
            process.destroy();
            if (!process.waitFor(15, TimeUnit.SECONDS)) {
                process.destroyForcibly();
                assertThat(process.waitFor(10, TimeUnit.SECONDS)).isTrue();
            }
        }
    }

    NodeProcess launch(String role) throws Exception {
        return launch(role, Map.of());
    }

    NodeProcess launch(String role, Map<String, String> overrides) throws Exception {
        // 子进程由系统直接分配端口，避免父进程释放预选端口后被其他进程抢占。
        String instance = role + "-" + UUID.randomUUID();
        Path portFile = directory.resolve(instance + ".port");
        Path logFile = directory.resolve(instance + ".log");
        // Windows 的命令行长度有限，仅将测试类路径写入本次测试的临时参数文件。
        String classpath =
                System.getProperty(
                        "surefire.test.class.path", System.getProperty("java.class.path"));
        assertThat(classpath).doesNotContain("\r", "\n");
        Path classpathFile = Files.createTempFile(directory, "classpath-", ".args");
        String quoted = classpath.replace("\\", "\\\\").replace("\"", "\\\"");
        Files.writeString(classpathFile, "-cp\n\"" + quoted + "\"\n");
        var args =
                new ArrayList<>(
                        List.of(
                                Path.of(System.getProperty("java.home"), "bin", "java").toString(),
                                "-Djava.io.tmpdir=" + directory,
                                "-Dtest.port.file=" + portFile,
                                "@" + classpathFile,
                                Node.class.getName(),
                                "--spring.config.location=classpath:/application-it.yml,classpath:/application-"
                                        + role
                                        + ".yml",
                                "--server.port=0",
                                "--app.redis.namespace=" + namespace,
                                "--interview.runs.loop-policy=A1",
                                "--interview.runs.route=TOOL",
                                "--interview.runs.capacity.queue-seconds=90",
                                "--knowledge.import.directory="
                                        + directory.resolve("imports-" + role),
                                "--knowledge.import.shared-directory="
                                        + directory.resolve("shared-imports"),
                                "--spring.jmx.enabled=false"));
        overrides.forEach((key, value) -> args.add("--" + key + "=" + value));
        var builder =
                new ProcessBuilder(args).redirectErrorStream(true).redirectOutput(logFile.toFile());
        var env = builder.environment();
        env.put("AI_MAX_CONCURRENT_CALLS", "4");
        env.put("APP_ROCKETMQ_ENDPOINTS", TestBroker.endpoints());
        env.put("APP_ROCKETMQ_RESOURCE_PREFIX", TestBroker.prefix());
        MiddlewareApplicationIT.redisProperties()
                .forEach(
                        (key, value) ->
                                env.put(
                                        key.replace('.', '_')
                                                .replace('-', '_')
                                                .toUpperCase(Locale.ROOT),
                                        value.toString()));
        var node = new NodeProcess(builder.start(), 0);
        try {
            long until = System.nanoTime() + TimeUnit.SECONDS.toNanos(65);
            while (System.nanoTime() < until && node.process().isAlive()) {
                try {
                    String bound = Files.exists(portFile) ? Files.readString(portFile) : "";
                    if (bound.endsWith("\n")) {
                        int port = Integer.parseInt(bound.trim());
                        if (request(port, "GET", "/api/health/ready", null, null).statusCode()
                                == 200) return new NodeProcess(node.process(), port);
                    }
                } catch (java.io.IOException ignored) {
                }
                Thread.sleep(200);
            }
            String log = Files.readString(logFile);
            for (String key :
                    List.of(
                            "IT_DATABASE_PASSWORD",
                            "ROCKETMQ_SECRET_KEY",
                            "REDIS_CACHE_PASSWORD",
                            "REDIS_RATE_PASSWORD")) {
                String secret = System.getenv(key);
                if (secret != null && !secret.isEmpty()) log = log.replace(secret, "[redacted]");
            }
            throw new AssertionError(
                    role + " did not start: " + log.substring(Math.max(0, log.length() - 8000)));
        } catch (Throwable ex) {
            node.close();
            throw ex;
        }
    }

    HttpResponse<String> request(int port, String method, String path, String token, Object body)
            throws Exception {
        return request(port, method, path, token, body, 5);
    }

    HttpResponse<String> request(
            int port, String method, String path, String token, Object body, int timeoutSeconds)
            throws Exception {
        return request(port, method, path, token, body, Duration.ofSeconds(timeoutSeconds));
    }

    HttpResponse<String> request(
            int port, String method, String path, String token, Object body, Duration timeout)
            throws Exception {
        var request =
                HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port + path))
                        .timeout(timeout);
        if (token != null) request.header("Authorization", "Bearer " + token);
        request.header("Content-Type", "application/json")
                .method(
                        method,
                        body == null
                                ? HttpRequest.BodyPublishers.noBody()
                                : HttpRequest.BodyPublishers.ofString(
                                        json.writeValueAsString(body)));
        return client.send(request.build(), HttpResponse.BodyHandlers.ofString());
    }

    static final Map<String, Object> FORMAL =
            Map.of("targetRole", "Java 后端", "totalRounds", 3, "experienceMode", "FORMAL");
    static final Map<String, Object> WITH_RESUME =
            Map.of("targetRole", "Java 后端", "resumeSummary", "负责缓存项目", "totalRounds", 3);

    Accepted start(int port, Account account, Map<String, Object> configuration, int timeoutSeconds)
            throws Exception {
        long started = System.nanoTime();
        var response =
                request(
                        port,
                        "POST",
                        "/api/interviews/start-commands",
                        account.token(),
                        Map.of(
                                "requestId",
                                UUID.randomUUID().toString(),
                                "configuration",
                                configuration),
                        timeoutSeconds);
        String runId = data(response, 202).path("runId").asString();
        return new Accepted(account, runId, (System.nanoTime() - started) / 1e6);
    }

    void completed(int port, String token, String id) throws Exception {
        long until = System.nanoTime() + TimeUnit.SECONDS.toNanos(20);
        JsonNode result = null;
        while (System.nanoTime() < until) {
            result =
                    json.readTree(
                                    request(port, "GET", "/api/interview-runs/" + id, token, null)
                                            .body())
                            .path("data");
            if (result.path("status").asString().equals("SUCCEEDED")) return;
            if (Set.of("FAILED", "CANCELLED", "EXPIRED").contains(result.path("status").asString()))
                fail("Worker ended without success: " + result);
            Thread.sleep(100);
        }
        fail("Worker did not complete run: " + result);
    }

    String upload(int port, String token) throws Exception {
        String boundary = "fixture" + UUID.randomUUID();
        String body =
                "--"
                        + boundary
                        + "\r\nContent-Disposition: form-data; name=\"file\"; filename=\"note.md\"\r\nContent-Type: text/plain\r\n\r\nshared file body\r\n--"
                        + boundary
                        + "--\r\n";
        try (var client = HttpClient.newHttpClient()) {
            var response =
                    client.send(
                            HttpRequest.newBuilder(
                                            URI.create(
                                                    "http://127.0.0.1:"
                                                            + port
                                                            + "/api/knowledge/imports/jobs"))
                                    .header("Authorization", "Bearer " + token)
                                    .header(
                                            "Content-Type",
                                            "multipart/form-data; boundary=" + boundary)
                                    .timeout(Duration.ofSeconds(5))
                                    .POST(HttpRequest.BodyPublishers.ofString(body))
                                    .build(),
                            HttpResponse.BodyHandlers.ofString());
            assertThat(response.statusCode()).as(response.body()).isEqualTo(200);
            return json.readTree(response.body()).at("/data/id").asString();
        }
    }

    void parsed(int port, String token, String id) throws Exception {
        long until = System.nanoTime() + TimeUnit.SECONDS.toNanos(20);
        while (System.nanoTime() < until) {
            var r =
                    json.readTree(
                            request(port, "GET", "/api/knowledge/imports/jobs/" + id, token, null)
                                    .body());
            if (r.at("/data/status").asString().equals("READY")) return;
            Thread.sleep(100);
        }
        fail("Worker did not parse shared file");
    }

    JdbcTemplate database() {
        return new JdbcTemplate(
                new DriverManagerDataSource(
                        System.getenv("IT_DATABASE_URL"),
                        System.getenv("IT_DATABASE_USERNAME"),
                        System.getenv("IT_DATABASE_PASSWORD")));
    }

    record Account(long owner, String token) {}

    Account register(int port, String prefix) throws Exception {
        var credentials =
                Map.of(
                        "username",
                        prefix
                                + "_"
                                + UUID.randomUUID().toString().replace("-", "").substring(0, 16),
                        "password",
                        "password123",
                        "displayName",
                        prefix);
        data(request(port, "POST", "/api/auth/register", null, credentials), 200);
        String token =
                data(request(port, "POST", "/api/auth/login", null, credentials), 200)
                        .path("token")
                        .asString();
        return new Account(
                data(request(port, "GET", "/api/users/me", token, null), 200).path("id").asLong(),
                token);
    }

    JsonNode data(HttpResponse<String> response, int status) {
        assertThat(response.statusCode()).as(response.body()).isEqualTo(status);
        return json.readTree(response.body()).path("data");
    }

    @Test
    void apiQueuesWithoutWorkerThenIndependentWorkerExecutesAndCanRestart() throws Exception {
        var jdbc = database();
        Account account = null;
        try (var api = launch("api")) {
            account = register(api.port(), "split");
            String token = account.token();
            try {
                String first = start(api.port(), account, FORMAL, 5).id();
                String firstImport = upload(api.port(), token);
                assertThat(
                                jdbc.queryForObject(
                                        "SELECT status FROM knowledge_import_jobs WHERE id=?",
                                        String.class,
                                        firstImport))
                        .isEqualTo("QUEUED");
                Thread.sleep(700);
                assertThat(
                                jdbc.queryForObject(
                                        "SELECT status FROM interview_runs WHERE id=?",
                                        String.class,
                                        first))
                        .isEqualTo("ACCEPTED");
                try (var worker = launch("worker")) {
                    assertThat(
                                    request(worker.port(), "POST", "/api/auth/demo", null, Map.of())
                                            .statusCode())
                            .isEqualTo(404);
                    completed(api.port(), token, first);
                    parsed(api.port(), token, firstImport);
                }
                String second = start(api.port(), account, FORMAL, 5).id();
                String secondImport = upload(api.port(), token);
                assertThat(
                                jdbc.queryForObject(
                                        "SELECT status FROM interview_runs WHERE id=?",
                                        String.class,
                                        second))
                        .isEqualTo("ACCEPTED");
                try (var restarted = launch("worker")) {
                    completed(api.port(), token, second);
                    parsed(api.port(), token, secondImport);
                }
            } finally {
                request(
                        api.port(),
                        "DELETE",
                        "/api/users/me",
                        token,
                        Map.of("currentPassword", "password123"));
            }
        } finally {
            cleanupMiddleware(account == null ? List.of() : List.of(account));
        }
    }

    /** 分位数取排序后的实际样本，保留每轮原始值以便合并各轮后重算 P95。 */
    static Map<String, Object> summary(List<Double> values) {
        var sorted = values.stream().sorted().toList();
        return Map.of(
                "count",
                sorted.size(),
                "mean",
                sorted.stream().mapToDouble(Double::doubleValue).average().orElseThrow(),
                "p50",
                sorted.get((int) Math.ceil(sorted.size() * .50) - 1),
                "p95",
                sorted.get((int) Math.ceil(sorted.size() * .95) - 1),
                "max",
                sorted.getLast(),
                "samples",
                values);
    }

    final List<Account> accounts = new ArrayList<>();

    record Accepted(Account account, String id, double httpMs) {}

    // 先保存逐任务数值，再做成功断言。失败时也能核对哪些已受理任务从未开始。
    void sample(String group, List<Accepted> accepted, JdbcTemplate jdbc) throws Exception {
        sample(group, accepted, jdbc, Map.of());
    }

    void sample(
            String group, List<Accepted> accepted, JdbcTemplate jdbc, Map<String, Double> progress)
            throws Exception {
        var data = new ArrayList<Map<String, Object>>();
        for (var run : accepted) {
            var observation = new LinkedHashMap<>(RunObservation.read(jdbc, run.id()));
            observation.put("http_ms", run.httpMs());
            if (progress.containsKey(run.id())) observation.put("sse_ms", progress.get(run.id()));
            data.add(observation);
        }
        var file = Path.of("target", "middleware-live", TestBroker.prefix(), "observations.jsonl");
        Files.createDirectories(file.getParent());
        Files.writeString(
                file,
                json.writeValueAsString(Map.of("group", group, "runs", data)) + "\n",
                java.nio.file.StandardOpenOption.CREATE,
                java.nio.file.StandardOpenOption.APPEND);
        for (var r : data) {
            var success = "SUCCEEDED".equals(r.get("status"));
            assertThat(((Number) r.get("commits")).intValue()).isEqualTo(success ? 1 : 0);
            if (success) assertThat(((Number) r.get("sessions")).intValue()).isOne();
        }
    }

    @EnabledIfEnvironmentVariable(named = "RUN_SPLIT_LOAD_TESTS", matches = "true")
    @Test
    void compareWorkersAndReplayDurableProgressWithCancellation() throws Exception {
        var jdbc = database();
        var report = new LinkedHashMap<String, Object>();
        String waves = System.getenv("SPLIT_WAVE_DELAY_MS");
        int delay = waves == null ? 600 : Integer.parseInt(waves);
        assertThat(delay).isBetween(100, 1500);
        try (var upstream = new Upstream()) {
            var settings =
                    Map.of(
                            "ai.provider",
                            "deepseek",
                            "ai.api-key",
                            "synthetic-local-only",
                            "ai.deepseek.base-url",
                            upstream.url(),
                            "ai.deepseek.timeout-seconds",
                            "25",
                            "interview.runs.decision-protocol",
                            "phased-v2",
                            "ai.resilience.max-concurrent-calls",
                            "6",
                            "app.rate-limit.redis.limit",
                            "100",
                            "app.outbox.publisher.batch-size",
                            "8");
            try (var api = launch("api", settings)) {
                Throwable failure = null;
                try {
                    for (int i = 0; i < (waves == null ? 8 : 12); i++)
                        accounts.add(register(api.port(), "load"));
                    try (var first = launch("worker", settings)) {
                        measure(api.port(), jdbc, upstream, 2, 2, "one-warmup");
                        report.put("oneWorker", measure(api.port(), jdbc, upstream, 2, 8, "one"));
                        if (waves != null) waves(api.port(), jdbc, upstream, 1, delay, report);
                        try (var second = launch("worker", settings)) {
                            measure(api.port(), jdbc, upstream, 4, 2, "two-warmup");
                            report.put(
                                    "twoWorkers", measure(api.port(), jdbc, upstream, 4, 8, "two"));
                            if (waves != null) waves(api.port(), jdbc, upstream, 2, delay, report);
                            checkSharedProgressAndCapacity(api.port(), jdbc, upstream, report);
                        }
                        checkRecovery(api.port(), jdbc, upstream, first, settings, report);
                    }
                } catch (Exception | AssertionError ex) {
                    failure = ex;
                    throw ex;
                } finally {
                    for (var account : accounts) {
                        try {
                            assertThat(
                                            request(
                                                            api.port(),
                                                            "DELETE",
                                                            "/api/users/me",
                                                            account.token(),
                                                            Map.of(
                                                                    "currentPassword",
                                                                    "password123"))
                                                    .statusCode())
                                    .isEqualTo(200);
                        } catch (Exception | AssertionError ex) {
                            if (failure != null) failure.addSuppressed(ex);
                            else throw ex;
                        }
                    }
                }
            }
        } finally {
            cleanupMiddleware(accounts);
        }
        report.put(
                "scope",
                "independent-jvms-real-mysql-redis-rocketmq-synthetic-json-upstream-durable-sse");
        report.put(
                "capacity",
                Map.of(
                        "sharedModelLimit",
                        6,
                        "processes",
                        3,
                        "workerPeakLimit",
                        4,
                        "apiModelLoadIncluded",
                        true,
                        "syntheticFinalDelayMs",
                        600));
        Files.writeString(
                Path.of(
                        "target",
                        "middleware-live",
                        TestBroker.prefix(),
                        "split-runtime-load.json"),
                json.writerWithDefaultPrettyPrinter().writeValueAsString(report));
    }

    void checkSharedProgressAndCapacity(
            int port, JdbcTemplate jdbc, Upstream upstream, Map<String, Object> report)
            throws Exception {
        // 总验证预算短于上游 gate 的 20 秒，且为模型的 25 秒期限保留响应与取消时间。
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(18);
        upstream.reset();
        upstream.gate = new CountDownLatch(1);
        upstream.workerCalls = new CountDownLatch(4);
        List<Accepted> accepted;
        var synchronous = new ArrayList<CompletableFuture<HttpResponse<String>>>();
        try {
            accepted = burst(port, 4, deadline);
            assertThat(upstream.workerCalls.await(remaining(deadline), TimeUnit.NANOSECONDS))
                    .as("both Workers hold two final model calls")
                    .isTrue();
            assertThat(upstream.peak.get()).isEqualTo(4);
            // 客户端断开后，服务端要到下次写入才感知。前两档用不同账号各读一次，
            // 末档每人首连再续读一次，即使尚未回收也不超过每人三个连接的真实上限。
            for (int size : List.of(1, 2, 4))
                try (var readers = Executors.newVirtualThreadPerTaskExecutor()) {
                    var progress = new ArrayList<Future<Double>>();
                    var reads = new ArrayList<ProgressRead>();
                    try {
                        int offset = size == 2 ? 1 : 0;
                        for (var run : accepted.subList(offset, offset + size)) {
                            var read = new ProgressRead();
                            reads.add(read);
                            progress.add(
                                    readers.submit(
                                            () ->
                                                    replayProgress(
                                                            port, run, deadline, read, size == 4)));
                        }
                        var timings = new ArrayList<Double>();
                        for (var result : progress)
                            timings.add(result.get(remaining(deadline), TimeUnit.NANOSECONDS));
                        report.put("sse" + size, timings);
                        if (size == 4) report.put("durableProgressReplayHttpMs", summary(timings));
                    } finally {
                        progress.forEach(future -> future.cancel(true));
                        reads.forEach(ProgressRead::close);
                        readers.shutdownNow();
                    }
                }
            upstream.apiCalls = new CountDownLatch(2);
            for (var account : accounts.subList(4, 6)) {
                var request =
                        HttpRequest.newBuilder(
                                        URI.create(
                                                "http://127.0.0.1:"
                                                        + port
                                                        + "/api/ai/resume/optimize-draft"))
                                .timeout(Duration.ofSeconds(20))
                                .header("Authorization", "Bearer " + account.token())
                                .header("Content-Type", "application/json")
                                .POST(
                                        HttpRequest.BodyPublishers.ofString(
                                                json.writeValueAsString(
                                                        Map.of(
                                                                "entries",
                                                                List.of(
                                                                        Map.of(
                                                                                "kind", "summary",
                                                                                "text", "负责缓存项目")),
                                                                "targetRole",
                                                                "Java 后端"))))
                                .build();
                synchronous.add(client.sendAsync(request, HttpResponse.BodyHandlers.ofString()));
            }
            assertThat(upstream.apiCalls.await(remaining(deadline), TimeUnit.NANOSECONDS)).isTrue();
            assertThat(upstream.active.get()).as("API 2 + two Workers 4").isEqualTo(6);
            assertThat(
                            request(
                                            port,
                                            "POST",
                                            "/api/ai/resume/optimize-draft",
                                            accounts.get(6).token(),
                                            Map.of(
                                                    "entries",
                                                    List.of(
                                                            Map.of(
                                                                    "kind", "summary", "text",
                                                                    "负责缓存项目")),
                                                    "targetRole",
                                                    "Java 后端"),
                                            Duration.ofNanos(remaining(deadline)))
                                    .statusCode())
                    .isEqualTo(503);
            assertThat(upstream.peak.get()).isEqualTo(6);
            report.put("aggregateProviderPeak", 6);
            report.put("apiOverloadRejectedBeforeProvider", true);
            var canceled = accepted.getFirst();
            assertThat(
                            request(
                                            port,
                                            "POST",
                                            "/api/interview-runs/" + canceled.id() + "/cancel",
                                            canceled.account().token(),
                                            Map.of(),
                                            Duration.ofNanos(remaining(deadline)))
                                    .statusCode())
                    .isEqualTo(200);
        } finally {
            upstream.gate.countDown();
        }
        for (var response : synchronous)
            assertThat(response.get(5, TimeUnit.SECONDS).statusCode()).isEqualTo(200);
        for (var run : accepted.subList(1, accepted.size()))
            completed(port, run.account().token(), run.id());
        awaitIdle(upstream);
        assertThat(
                        jdbc.queryForObject(
                                "SELECT status FROM interview_runs WHERE id=?",
                                String.class,
                                accepted.getFirst().id()))
                .isEqualTo("CANCELLED");
        assertThat(
                        jdbc.queryForObject(
                                "SELECT COUNT(*) FROM interview_run_events WHERE run_id=? AND type='turn.committed'",
                                Integer.class,
                                accepted.getFirst().id()))
                .isZero();
        for (var run : accepted.subList(1, accepted.size())) {
            assertThat(
                            jdbc.queryForObject(
                                    "SELECT COUNT(*) FROM interview_run_events WHERE run_id=? AND type='turn.committed'",
                                    Integer.class,
                                    run.id()))
                    .isEqualTo(1);
        }
        sample("in-flight", accepted, jdbc);
        report.put("inFlightCancellation", "PASSED");
    }

    Map<String, Object> terminal(String group, Accepted run, JdbcTemplate jdbc) throws Exception {
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(70);
        while (System.nanoTime() < deadline) {
            var status =
                    jdbc.queryForObject(
                            "SELECT status FROM interview_runs WHERE id=?", String.class, run.id());
            if (Set.of("SUCCEEDED", "FAILED", "CANCELLED", "EXPIRED").contains(status)) break;
            Thread.sleep(150);
        }
        sample(group, List.of(run), jdbc);
        return RunObservation.read(jdbc, run.id());
    }

    void checkRecovery(
            int port,
            JdbcTemplate jdbc,
            Upstream upstream,
            NodeProcess first,
            Map<String, String> settings,
            Map<String, Object> report)
            throws Exception {
        upstream.reset();
        upstream.invalidOutput = true;
        try {
            var bad = terminal("invalid", start(port, accounts.get(5), WITH_RESUME, 5), jdbc);
            assertThat(bad).containsEntry("status", "FAILED");
        } finally {
            upstream.invalidOutput = false;
        }
        awaitIdle(upstream);
        upstream.reset();
        // 只有取证请求允许持久退避。最终生成收到明确的失败响应后不得隐式重发。
        upstream.failOnce.set("FINAL");
        var failed = terminal("final504", start(port, accounts.get(6), WITH_RESUME, 5), jdbc);
        assertThat(failed)
                .containsEntry("status", "FAILED")
                .containsEntry("error_code", "MODEL_HTTP_504");
        assertThat(upstream.sends.get()).isEqualTo(2);
        awaitIdle(upstream);
        upstream.reset();
        upstream.failOnce.set("ACTION");
        var retry = terminal("gateway504", start(port, accounts.get(6), WITH_RESUME, 5), jdbc);
        assertThat(retry).containsEntry("status", "SUCCEEDED");
        assertThat(upstream.sends.get()).isEqualTo(3);
        awaitIdle(upstream);

        // 只强制结束本测试启动的 Worker。让租约自然到期，保留数据库、API、MQ 与上游。
        upstream.reset();
        upstream.gate = new CountDownLatch(1);
        upstream.workerCalls = new CountDownLatch(1);
        Accepted interrupted, finalCall;
        try {
            finalCall = start(port, accounts.get(7), WITH_RESUME, 5);
            assertThat(upstream.workerCalls.await(12, TimeUnit.SECONDS)).isTrue();
            // 同一进程的两个槽分别停在 FINAL 和 ACTION，一次中断验证两条恢复路径。
            upstream.workerCalls = new CountDownLatch(1);
            upstream.holdAction = true;
            interrupted = start(port, accounts.get(5), WITH_RESUME, 5);
            assertThat(upstream.workerCalls.await(6, TimeUnit.SECONDS)).isTrue();
            sample("before-kill-final", List.of(finalCall), jdbc);
            sample("before-kill", List.of(interrupted), jdbc);
            first.process().destroyForcibly();
            assertThat(first.process().waitFor(10, TimeUnit.SECONDS)).isTrue();
        } finally {
            upstream.holdAction = false;
            upstream.gate.countDown();
        }
        try (var replacement = launch("worker", settings)) {
            var recovered = terminal("takeover", interrupted, jdbc);
            assertThat(recovered).containsEntry("status", "SUCCEEDED");
            assertThat(((Number) recovered.get("epoch")).longValue()).isGreaterThanOrEqualTo(3);
            assertThat(((Number) recovered.get("unknown_attempts")).intValue()).isOne();
            // FINAL 请求可能已经计费，不得再发一次或擅自使用修复额度。
            var guarded = terminal("takeover-final", finalCall, jdbc);
            assertThat(guarded)
                    .containsEntry("status", "FAILED")
                    .containsEntry("error_code", "RUN_BUDGET");
            assertThat(((Number) guarded.get("epoch")).longValue()).isGreaterThanOrEqualTo(3);
            assertThat(((Number) guarded.get("unknown_attempts")).intValue()).isOne();
            assertThat(((Number) guarded.get("model_attempts")).intValue()).isEqualTo(2);
            assertThat(upstream.sends.get()).isEqualTo(5);
            report.put("workerRecovery", recovered);
        }
    }

    List<Accepted> burst(int port, int size) throws Exception {
        return burst(port, size, System.nanoTime() + TimeUnit.SECONDS.toNanos(10));
    }

    List<Accepted> burst(int port, int size, long deadline) throws Exception {
        try (var executor = Executors.newVirtualThreadPerTaskExecutor()) {
            var gate = new CountDownLatch(1);
            var futures = new ArrayList<Future<Accepted>>();
            try {
                for (var account : accounts.subList(0, size))
                    futures.add(
                            executor.submit(
                                    () -> {
                                        gate.await();
                                        return start(port, account, WITH_RESUME, 5);
                                    }));
                gate.countDown();
                var accepted = new ArrayList<Accepted>();
                for (var future : futures)
                    accepted.add(future.get(remaining(deadline), TimeUnit.NANOSECONDS));
                return accepted;
            } finally {
                futures.forEach(future -> future.cancel(true));
            }
        }
    }

    // 只改变 Worker 数。两边沿用同一组账号、请求、延迟与上游并发上限。
    void waves(
            int port,
            JdbcTemplate jdbc,
            Upstream upstream,
            int workers,
            int delay,
            Map<String, Object> report)
            throws Exception {
        upstream.finalDelayMs = delay;
        try {
            report.put("waveFinalDelayMs", delay);
            for (int size : List.of(1, 4, 8, 12)) {
                var group = "wave-" + workers + "-" + size;
                report.put(group, measure(port, jdbc, upstream, workers * 2, size, group));
            }
        } finally {
            upstream.finalDelayMs = 600;
        }
    }

    // 从各自订阅时刻到首条 model.started，含已持久化事件回放。与队列、执行时间重叠。
    void observeProgress(int port, List<Accepted> accepted, Map<String, Double> timings)
            throws Exception {
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(25);
        try (var readers = Executors.newVirtualThreadPerTaskExecutor()) {
            var streams = new ArrayList<ProgressRead>();
            var pending = new LinkedHashMap<String, Future<Double>>();
            try {
                for (var run : accepted) {
                    var stream = new ProgressRead();
                    streams.add(stream);
                    pending.put(
                            run.id(),
                            readers.submit(
                                    () -> replayProgress(port, run, deadline, stream, false)));
                }
                for (var entry : pending.entrySet())
                    timings.put(
                            entry.getKey(),
                            entry.getValue().get(remaining(deadline), TimeUnit.NANOSECONDS));
            } finally {
                pending.values().forEach(task -> task.cancel(true));
                streams.forEach(ProgressRead::close);
                readers.shutdownNow();
            }
        }
    }

    Map<String, Object> measure(
            int port, JdbcTemplate jdbc, Upstream upstream, int limit, int size, String group)
            throws Exception {
        upstream.reset();
        long started = System.nanoTime();
        var accepted = burst(port, size);
        var progress = new LinkedHashMap<String, Double>();
        long finished;
        try {
            if (group.startsWith("wave-")) observeProgress(port, accepted, progress);
            for (var run : accepted) completed(port, run.account().token(), run.id());
            finished = System.nanoTime();
        } finally {
            sample(group, accepted, jdbc, progress);
        }
        awaitIdle(upstream);
        double elapsed = (finished - started) / 1e9;
        assertThat(upstream.peak.get()).isBetween(1, limit);
        if (limit == 4 && size >= 4 && !group.startsWith("wave-"))
            assertThat(upstream.peak.get())
                    .as("second Worker contributes concurrent execution")
                    .isGreaterThan(2);
        assertThat(upstream.sends.get()).isEqualTo(2 * size); // 每次运行仅有 ACTION 与 FINAL 两次调用。
        var queue = new ArrayList<Double>();
        var total = new ArrayList<Double>();
        for (var run : accepted) {
            queue.add(
                    jdbc.queryForObject(
                            "SELECT TIMESTAMPDIFF(MICROSECOND,created_at,first_started_at)/1000.0 FROM interview_runs WHERE id=?",
                            Double.class,
                            run.id()));
            total.add(
                    jdbc.queryForObject(
                            "SELECT TIMESTAMPDIFF(MICROSECOND,created_at,updated_at)/1000.0 FROM interview_runs WHERE id=?",
                            Double.class,
                            run.id()));
            assertThat(
                            jdbc.queryForObject(
                                    "SELECT COUNT(*) FROM interview_run_events WHERE run_id=? AND type='turn.committed'",
                                    Integer.class,
                                    run.id()))
                    .isEqualTo(1);
        }
        return Map.of(
                "completed",
                size,
                "throughputPerSecond",
                size / elapsed,
                "elapsedSeconds",
                elapsed,
                "peakProviderCalls",
                upstream.peak.get(),
                "providerSends",
                upstream.sends.get(),
                "httpMs",
                summary(accepted.stream().map(Accepted::httpMs).toList()),
                "queueMs",
                summary(queue),
                "endToEndMs",
                summary(total));
    }

    static long remaining(long deadline) throws TimeoutException {
        long nanos = deadline - System.nanoTime();
        if (nanos <= 0)
            throw new TimeoutException("Shared progress verification exceeded its total deadline");
        return nanos;
    }

    /** 协调线程关闭正在读的响应；即使取消发生在响应到达前，也不能留下未关闭的流。 */
    static final class ProgressRead implements AutoCloseable {
        private InputStream stream;
        private boolean closed;

        synchronized void attach(InputStream value) throws IOException {
            if (closed) {
                value.close();
                throw new IOException("Progress read cancelled");
            }
            stream = value;
        }

        synchronized void detach() {
            stream = null;
        }

        @Override
        public void close() {
            InputStream current;
            synchronized (this) {
                closed = true;
                current = stream;
                stream = null;
            }
            if (current != null)
                try {
                    current.close();
                } catch (IOException ignored) {
                    // 读者的 try-with-resources 仍会关闭响应；取消清理不得掩盖原始断言或超时。
                }
        }
    }

    double replayProgress(int port, Accepted run, long deadline, ProgressRead read, boolean resume)
            throws Exception {
        long started = System.nanoTime();
        long action = modelStarted(port, run, 0, deadline, read);
        if (!resume) return (System.nanoTime() - started) / 1e6;
        long finalCall = modelStarted(port, run, action, deadline, read);
        assertThat(finalCall)
                .as("Last-Event-ID resumes after the ACTION attempt")
                .isGreaterThan(action);
        return (System.nanoTime() - started) / 1e6;
    }

    long modelStarted(int port, Accepted run, long after, long deadline, ProgressRead read)
            throws Exception {
        var response =
                client.send(
                        HttpRequest.newBuilder(
                                        URI.create(
                                                "http://127.0.0.1:"
                                                        + port
                                                        + "/api/interview-runs/"
                                                        + run.id()
                                                        + "/events"))
                                .timeout(Duration.ofNanos(remaining(deadline)))
                                .header("Authorization", "Bearer " + run.account().token())
                                .header("Last-Event-ID", Long.toString(after))
                                .build(),
                        HttpResponse.BodyHandlers.ofInputStream());
        try (var reader =
                new BufferedReader(
                        new InputStreamReader(response.body(), StandardCharsets.UTF_8))) {
            read.attach(response.body());
            assertThat(response.statusCode()).isEqualTo(200);
            String line;
            long eventId = 0, last = after;
            while ((line = reader.readLine()) != null) {
                assertThat(line).doesNotContain("PRIVATE_REASONING_SENTINEL");
                if (line.startsWith("id:")) eventId = Long.parseLong(line.substring(3).trim());
                if (line.startsWith("data:")) {
                    var event = json.readTree(line.substring(5).trim());
                    assertThat(event.path("runId").asString()).isEqualTo(run.id());
                    assertThat(event.path("seq").asLong()).isEqualTo(eventId).isGreaterThan(last);
                    last = eventId;
                    if (event.path("type").asString().equals("model.started")) return eventId;
                }
            }
        } finally {
            read.detach();
        }
        throw new AssertionError("No persisted model progress from Worker");
    }

    void awaitIdle(Upstream upstream) throws InterruptedException {
        long until = System.nanoTime() + TimeUnit.SECONDS.toNanos(5);
        while (upstream.active.get() != 0 && System.nanoTime() < until) Thread.sleep(20);
        assertThat(upstream.active.get()).isZero();
    }

    void cleanupMiddleware(List<Account> accounts) {
        var config =
                new RedisStandaloneConfiguration(
                        MiddlewareApplicationIT.env("REDIS_RATE_HOST", "127.0.0.1"),
                        Integer.parseInt(MiddlewareApplicationIT.env("REDIS_RATE_PORT", "6379")));
        config.setPassword(MiddlewareApplicationIT.env("REDIS_RATE_PASSWORD", ""));
        var factory = new LettuceConnectionFactory(config);
        factory.afterPropertiesSet();
        factory.start();
        try {
            var redis = new StringRedisTemplate(factory);
            redis.delete(
                    List.of(
                            namespace + ":{ai-call}:leases",
                            namespace + ":{ai-call}:circuit",
                            namespace + ":{sse}:all",
                            "{" + namespace + ":run-retention}:lease",
                            "{" + namespace + ":run-retention}:cursor"));
            for (var account : accounts) {
                redis.delete(namespace + ":{sse}:owner:" + account.owner());
                redis.delete(namespace + ":rate:ai-submit:" + account.owner());
            }
        } finally {
            factory.destroy();
        }
    }

    @Nested
    @EnabledIfEnvironmentVariable(named = "RUN_MIDDLEWARE_BENCHMARK", matches = "true")
    @DirtiesContext
    @SpringBootTest(
            webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT,
            properties = {
                "app.cache.questions.enabled=true",
                "app.rate-limit.redis.enabled=true",
                "app.rate-limit.redis.limit=100",
                "app.run-dispatch.mode=rocketmq",
                "interview.runs.worker-enabled=true",
                "app.outbox.publisher.interval-ms=500",
                "app.run-recovery.interval-ms=5000",
                "interview.runs.capacity.max-active=4",
                "interview.runs.capacity.max-outstanding=20",
                "interview.runs.capacity.queue-seconds=10"
            })
    class Benchmark extends IntegrationTestBase {
        static final String namespace = "zhizhida.test.benchmark." + UUID.randomUUID();
        static final int publisherInterval =
                setting("BENCHMARK_PUBLISHER_INTERVAL_MS", 500, 1, 500);
        static final int publisherBatchSize = setting("BENCHMARK_PUBLISHER_BATCH_SIZE", 1, 1, 32);
        static final int publisherBatchBudget =
                setting("BENCHMARK_PUBLISHER_BATCH_BUDGET_MS", 100, 1, 1000);

        static int setting(String key, int fallback, int minimum, int maximum) {
            int value =
                    Integer.parseInt(System.getenv().getOrDefault(key, Integer.toString(fallback)));
            if (value < minimum || value > maximum)
                throw new IllegalArgumentException(key + " must be " + minimum + ".." + maximum);
            return value;
        }

        @DynamicPropertySource
        static void middleware(DynamicPropertyRegistry p) {
            p.add("app.outbox.publisher.interval-ms", () -> publisherInterval);
            p.add("app.outbox.publisher.batch-size", () -> publisherBatchSize);
            p.add("app.outbox.publisher.batch-budget-ms", () -> publisherBatchBudget);
            p.add("app.redis.namespace", () -> namespace);
            TestBroker.properties(p);
            MiddlewareApplicationIT.redisProperties()
                    .forEach((key, value) -> p.add(key, () -> value));
        }

        @Autowired JdbcTemplate jdbc;
        @Autowired QuestionCatalog catalog;
        @Autowired RunDispatchOutbox outbox;
        @Autowired MeterRegistry metrics;
        @Autowired RocketTransport transport;

        @Autowired
        @Qualifier("questionCacheRedisTemplate")
        StringRedisTemplate cache;

        @Autowired
        @Qualifier("submissionRedisTemplate")
        StringRedisTemplate rate;

        @LocalServerPort int port;
        final Map<String, Object> report = new LinkedHashMap<>();

        List<Accepted> burst(int count) throws Exception {
            try (var executor = Executors.newFixedThreadPool(count)) {
                var gate = new CountDownLatch(1);
                var futures = new ArrayList<Future<Accepted>>();
                for (var account : accounts.subList(0, count))
                    futures.add(
                            executor.submit(
                                    () -> {
                                        assertThat(gate.await(10, TimeUnit.SECONDS)).isTrue();
                                        return start(port, account, FORMAL, 10);
                                    }));
                gate.countDown();
                var result = new ArrayList<Accepted>();
                for (var future : futures) result.add(future.get(15, TimeUnit.SECONDS));
                return result;
            }
        }

        List<Map<String, Object>> rows(List<Accepted> accepted) {
            return accepted.stream()
                    .map(
                            run ->
                                    jdbc.queryForMap(
                                            "SELECT status,"
                                                    + "TIMESTAMPDIFF(MICROSECOND,created_at,first_started_at)/1000.0 AS queue_ms,"
                                                    + "TIMESTAMPDIFF(MICROSECOND,first_started_at,updated_at)/1000.0 AS execution_ms,"
                                                    + "TIMESTAMPDIFF(MICROSECOND,created_at,updated_at)/1000.0 AS total_ms "
                                                    + "FROM interview_runs WHERE id=?",
                                            run.id()))
                    .toList();
        }

        Map<String, Object> drain(List<Accepted> accepted, String group) throws Exception {
            long start = System.nanoTime(), until = start + TimeUnit.SECONDS.toNanos(25);
            double oldest = 0;
            long pending = 0;
            while (true) {
                pending = Math.max(pending, outbox.pending());
                oldest = Math.max(oldest, outbox.oldestPendingSeconds());
                var rows = rows(accepted);
                if (rows.stream()
                        .noneMatch(r -> Set.of("ACCEPTED", "RUNNING").contains(r.get("status")))) {
                    double drainMs = (System.nanoTime() - start) / 1e6;
                    sample(group, accepted, jdbc);
                    assertThat(rows)
                            .allSatisfy(r -> assertThat(r.get("status")).isEqualTo("SUCCEEDED"));
                    assertThat(outbox.pending()).isZero();
                    return Map.of(
                            "completed",
                            rows.size(),
                            "drainMs",
                            drainMs,
                            "sampledMaxPending",
                            pending,
                            "sampledOldestPendingSeconds",
                            oldest,
                            "acceptHttpMs",
                            summary(accepted.stream().map(Accepted::httpMs).toList()),
                            "queueMs",
                            column(rows, "queue_ms"),
                            "executionMs",
                            column(rows, "execution_ms"),
                            "endToEndMs",
                            column(rows, "total_ms"));
                }
                if (System.nanoTime() >= until) {
                    sample(group, accepted, jdbc);
                    fail("bounded benchmark drain");
                }
                Thread.sleep(50);
            }
        }

        static Map<String, Object> column(List<Map<String, Object>> rows, String key) {
            return summary(rows.stream().map(r -> ((Number) r.get(key)).doubleValue()).toList());
        }

        double counter(String outcome) {
            return metrics.counter("zhizhida.question.cache", "outcome", outcome).count();
        }

        Map<String, Object> cacheSamples(String key, int version, boolean cold) {
            var durations = new ArrayList<Double>();
            double sources = counter("source"), hits = counter("hit");
            for (int i = 0; i < 50; i++) {
                if (cold) cache.delete(key); // 淘汰缓存的耗时不计入查询时间。
                long start = System.nanoTime();
                catalog.requirePublishedForExecution(
                        accounts.getFirst().owner(), "qb-java-001", version);
                durations.add((System.nanoTime() - start) / 1e6);
            }
            double sourceReads = counter("source") - sources, cacheHits = counter("hit") - hits;
            assertThat(sourceReads).isEqualTo(cold ? 50 : 0);
            assertThat(cacheHits).isEqualTo(cold ? 0 : 50);
            return Map.of(
                    "catalogMs",
                    summary(durations),
                    "bodySourceReads",
                    sourceReads,
                    "hits",
                    cacheHits,
                    "hitRatio",
                    cacheHits / 50);
        }

        void measureWarmSourceCreation(int version) throws Exception {
            // 快照缓存用于创建训练来源；GET /questions/{id} 不经过此缓存。
            var httpSamples = new ArrayList<Double>();
            double beforeHits = counter("hit"), beforeSources = counter("source");
            for (int i = 0; i < 20; i++) {
                long start = System.nanoTime();
                var task =
                        data(
                                request(
                                        port,
                                        "POST",
                                        "/api/interviews/training-tasks/from-source",
                                        accounts.getFirst().token(),
                                        Map.of(
                                                "requestId",
                                                UUID.randomUUID().toString(),
                                                "sourceType",
                                                "QUESTION",
                                                "questionId",
                                                "qb-java-001",
                                                "questionVersion",
                                                version)),
                                200);
                httpSamples.add((System.nanoTime() - start) / 1e6);
                data(
                        request(
                                port,
                                "DELETE",
                                "/api/interviews/training-tasks/" + task.path("id").asString(),
                                accounts.getFirst().token(),
                                null),
                        200);
            }
            assertThat(counter("source") - beforeSources).isZero();
            assertThat(counter("hit") - beforeHits).isEqualTo(20);
            report.put("warmSourceCreationHttpMs", summary(httpSamples));
        }

        void measureBurstWaves() throws Exception {
            drain(burst(4), "warmup");
            var ramp = new ArrayList<Map<String, Object>>();
            for (int n : new int[] {1, 4, 8}) {
                long start = System.nanoTime();
                var result = new LinkedHashMap<>(drain(burst(n), "ramp-" + n));
                result.put("wallSeconds", (System.nanoTime() - start) / 1e9);
                ramp.add(result);
            }
            report.put("ramp", ramp);
            var waves = new ArrayList<Map<String, Object>>();
            for (int i = 0; i < 3; i++) {
                long start = System.nanoTime();
                var result = new LinkedHashMap<>(drain(burst(12), "wave-" + (i + 1)));
                double seconds = (System.nanoTime() - start) / 1e9;
                result.put("wallSeconds", seconds);
                result.put("completedPerSecond", 12 / seconds);
                waves.add(result);
            }
            report.put("burstWaves", waves);
        }

        void measureConsumerRecovery() throws Exception {
            transport.pause("run-workers");
            try {
                var queued = burst(6);
                long until = System.nanoTime() + TimeUnit.SECONDS.toNanos(6);
                while (outbox.pending() != 0) {
                    assertThat(System.nanoTime())
                            .as("outbox publish while consumers stopped")
                            .isLessThan(until);
                    Thread.sleep(50);
                }
                Thread.sleep(1000);
                assertThat(rows(queued))
                        .allSatisfy(r -> assertThat(r.get("status")).isEqualTo("ACCEPTED"));
                // 等积压任务全部发布后才恢复领取，从恢复时刻起单独计算这批任务的排空耗时。
                long resume = System.nanoTime();
                transport.resume("run-workers");
                var result = new LinkedHashMap<>(drain(queued, "resume"));
                result.put("resumeToCompletedMs", (System.nanoTime() - resume) / 1e6);
                result.put(
                        "fault",
                        "worker polling paused and resumed; broker and application remain alive");
                report.put("consumerRecovery", result);
            } finally {
                transport.resume("run-workers");
            }
        }

        @Test
        void measureCacheBurstAndConsumerRecovery() throws Exception {
            String snapshotKey = null;
            try {
                for (int i = 0; i < 12; i++) accounts.add(register(port, "bench"));
                int version =
                        jdbc.queryForObject(
                                "SELECT version FROM question_bank WHERE id='qb-java-001'",
                                Integer.class);
                snapshotKey = namespace + ":question:snapshot:s1:qb-java-001:v" + version;
                for (int i = 0; i < 10; i++)
                    catalog.requirePublishedForExecution(
                            accounts.getFirst().owner(), "qb-java-001", version);
                report.put("schemaVersion", 1);
                report.put("measuredAt", java.time.Instant.now().toString());
                report.put(
                        "middleware",
                        Map.of(
                                "brokerImage",
                                System.getenv().getOrDefault("ROCKETMQ_TEST_IMAGE", "external"),
                                "sdkVersion",
                                "5.2.2",
                                "mysqlVersion",
                                jdbc.queryForObject("SELECT VERSION()", String.class),
                                "receiveWaitMs",
                                System.getenv().getOrDefault("ROCKETMQ_RECEIVE_WAIT_MS", "200")));
                report.put(
                        "environment",
                        Map.of(
                                "java",
                                System.getProperty("java.version"),
                                "os",
                                System.getProperty("os.name"),
                                "availableProcessors",
                                Runtime.getRuntime().availableProcessors(),
                                "model",
                                "mock",
                                "processes",
                                1,
                                "publisherIntervalMs",
                                publisherInterval,
                                "consumerConcurrency",
                                2,
                                "receiveBatchSize",
                                1,
                                "queueDeadlineSeconds",
                                10));
                report.put(
                        "publisher",
                        Map.of(
                                "intervalMs",
                                publisherInterval,
                                "batchSize",
                                publisherBatchSize,
                                "batchBudgetMs",
                                publisherBatchBudget,
                                "maxInFlight",
                                1));
                report.put("coldCache", cacheSamples(snapshotKey, version, true));
                report.put("warmCache", cacheSamples(snapshotKey, version, false));
                measureWarmSourceCreation(version);
                measureBurstWaves();
                measureConsumerRecovery();
                var observed = new java.util.TreeMap<String, Object>();
                for (var meter : metrics.getMeters()) {
                    String name = meter.getId().getName();
                    if (!(name.startsWith("zhizhida.run.")
                            || name.startsWith("zhizhida.outbox.")
                            || name.startsWith("hikaricp.connections."))) continue;
                    var values = new LinkedHashMap<String, Double>();
                    for (var m : meter.measure()) {
                        double value = m.getValue();
                        if (Double.isFinite(value)) values.put(m.getStatistic().name(), value);
                    }
                    observed.put(name + meter.getId().getTags(), values);
                }
                report.put("meters", observed);
                for (String name :
                        List.of(
                                "zhizhida.run.duration",
                                "zhizhida.run.queue.duration",
                                "zhizhida.run.execution.duration")) {
                    assertThat(metrics.get(name).tag("status", "succeeded").timer().count())
                            .isEqualTo(59);
                }
                report.put(
                        "limitations",
                        List.of(
                                "Local single-process middleware baseline with mock AI; not production capacity or provider throughput",
                                "Three waves of 12; nearest-rank percentiles; retain samples; no latency assertions",
                                "Database polling every 50 ms adds observer overhead; pending maxima are sampled after submission",
                                "Cold cache includes Redis miss/write plus database body read; warm cache still checks publication/version in MySQL",
                                "Consumer recovery excludes JVM restart and broker restart; split-process correctness is covered by SplitRuntimeIT"));
            } finally {
                transport.pause("run-workers");
                try {
                    for (var account : accounts) {
                        data(
                                request(
                                        port,
                                        "DELETE",
                                        "/api/users/me",
                                        account.token(),
                                        Map.of("currentPassword", "password123")),
                                200);
                        rate.delete(namespace + ":rate:ai-submit:" + account.owner());
                    }
                } finally {
                    if (snapshotKey != null) cache.delete(snapshotKey);
                }
            }
            // 所有断言与清理成功后才写出新结果，报告中不得包含账号或凭据。
            Files.writeString(
                    Path.of(
                            "target",
                            "middleware-live",
                            TestBroker.prefix(),
                            "middleware-benchmark.json"),
                    objectMapper.writerWithDefaultPrettyPrinter().writeValueAsString(report));
        }
    }
}
