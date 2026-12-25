package cn.edu.whu.zhizhida.interview;

import static org.assertj.core.api.Assertions.assertThat;

import cn.edu.whu.zhizhida.ai.api.AiMode;
import cn.edu.whu.zhizhida.common.Sha256;
import cn.edu.whu.zhizhida.interview.api.QuestionSnapshot;
import cn.edu.whu.zhizhida.interview.execution.InterviewRunStore;
import cn.edu.whu.zhizhida.observability.AgentTelemetry;
import java.net.URI;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.nio.file.StandardOpenOption;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.springframework.test.context.bean.override.mockito.MockitoSpyBean;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * Export public, committed results from isolated accounts through the actual command and worker
 * paths.
 */
@SpringBootTest(
        webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT,
        properties = {
            "interview.runs.worker-enabled=false",
            "interview.runs.loop-policy=A1",
            "interview.agent.adaptive-routing-enabled=true",
            "spring.test.mockmvc.print=none"
        })
@EnabledIfEnvironmentVariable(named = "BRANCH_REPLAY_DIRECTORY", matches = ".+")
class BranchReplayGenerationIT extends InterviewRunScenario {
    @Autowired JdbcTemplate jdbc;
    @Autowired AiMode mode;
    @MockitoSpyBean AgentTelemetry telemetry;
    private Path directory;
    private Path evidenceDirectory;
    private String currentCase;

    @DynamicPropertySource
    static void configureProvider(DynamicPropertyRegistry properties) {
        String provider = System.getenv().getOrDefault("BRANCH_REPLAY_PROVIDER", "mock");
        if (!List.of("mock", "deepseek").contains(provider))
            throw new IllegalArgumentException("Unsupported branch replay provider");
        properties.add("ai.provider", () -> provider);
        if (provider.equals("deepseek")) {
            if (!"true".equals(System.getenv("RUN_REAL_AGENT_EVAL")))
                throw new IllegalArgumentException("Explicit real replay required");
            URI uri = URI.create(System.getenv("DEEPSEEK_BASE_URL"));
            if (!"http".equals(uri.getScheme())
                    || !"127.0.0.1".equals(uri.getHost())
                    || uri.getPort() < 1
                    || uri.getPort() > 65535
                    || uri.getRawUserInfo() != null
                    || uri.getRawQuery() != null
                    || uri.getRawFragment() != null
                    || !List.of("", "/", "/v1", "/v1/").contains(uri.getRawPath()))
                throw new IllegalArgumentException(
                        "Real replay requires its dedicated loopback budget proxy");
            String model = System.getenv("DEEPSEEK_MODEL");
            String proxyToken = System.getenv("DEEPSEEK_API_KEY");
            if (model == null
                    || !model.matches("[A-Za-z0-9_.-]{1,100}")
                    || proxyToken == null
                    || proxyToken.isBlank())
                throw new IllegalArgumentException("Missing replay model or proxy token");
            properties.add("ai.deepseek.base-url", uri::toString);
            properties.add("ai.deepseek.model", () -> model);
            properties.add("ai.deepseek.thinking", () -> "disabled");
            properties.add("ai.api-key", () -> proxyToken);
        }
    }

    @Test
    void exportFrozenCases() throws Exception {
        boolean real = "deepseek".equals(System.getenv("BRANCH_REPLAY_PROVIDER"));
        assertThat(mode).isEqualTo(real ? AiMode.MODEL : AiMode.MOCK);
        directory = Path.of(System.getenv("BRANCH_REPLAY_DIRECTORY")).toRealPath();
        Path root = Path.of("..", ".runtime").toRealPath();
        assertThat(directory.getParent()).isEqualTo(root);
        assertThat(directory.getFileName().toString()).startsWith("branch-replay-");
        var results = objectMapper.createArrayNode();
        var fixtures = objectMapper.readTree(Files.readString(directory.resolve("inputs.json")));
        if (real) {
            assertThat(fixtures.isArray() && fixtures.size() == 1).isTrue();
            evidenceDirectory =
                    Path.of(System.getenv("BRANCH_REPLAY_EVIDENCE_DIRECTORY")).toRealPath();
            assertThat(evidenceDirectory.getParent())
                    .isEqualTo(Path.of("..", "outputs", "branch-replay").toRealPath());
            Files.createFile(evidenceDirectory.resolve("progress.jsonl"));
            if (recordCandidates()) Files.createFile(evidenceDirectory.resolve("validation.jsonl"));
        }
        for (var fixture : fixtures) {
            currentCase = fixture.path("caseId").asString();
            assertThat(currentCase).isIn("order-idempotency", "order-paraphrase");
            assertThat(fixture.path("branches").size()).isEqualTo(2);
            for (var branch : fixture.path("branches"))
                assertThat(branch.path("answers").size()).isEqualTo(2);
            var result = replay(fixture, false);
            results.add(result);
            Files.writeString(
                    directory.resolve(currentCase + ".json"),
                    result.toPrettyString(),
                    StandardOpenOption.CREATE_NEW);
        }
        if (!real && fixtures.size() == 2) {
            // The cancellation regression uses an extra local-only experiment.
            var partial = replay(fixtures.path(fixtures.size() - 1), true);
            assertThat(partial.at("/branches/0/status").asString()).isEqualTo("FAILED");
            assertThat(partial.at("/branches/0/turns/0/error").asString()).contains("CANCEL");
            assertThat(partial.at("/branches/1/status").asString()).isEqualTo("SUCCEEDED");
            assertThat(partial.at("/branches/1/turns").size()).isEqualTo(2);
        }
        Files.writeString(
                directory.resolve("runs.json"),
                results.toPrettyString(),
                StandardOpenOption.CREATE_NEW);
    }

    private JsonNode replay(JsonNode fixture, boolean cancelFirstBranch) throws Exception {
        var question = seedQuestion(fixture);
        Map<String, Object> config =
                Map.of(
                        "targetRole",
                        question.title(),
                        "totalRounds",
                        3,
                        "questionId",
                        question.id(),
                        "questionVersion",
                        question.version());
        token = account("分支实验父会话");
        owner = ownerId(token);
        String parentToken = token;
        var parentRun = acceptStart(config);
        runSuccessfully(parentRun);
        var parentRow = store.get(owner, parentRun);
        assertThat(parentRow.attempts()).as("fixed opening").isZero();
        String parentId = parentRow.sessionId();
        var parent = session(parentId);
        var modelConfig = objectMapper.readTree(parentRow.config());
        if (mode == AiMode.MODEL) {
            assertThat(modelConfig.path("provider").asString()).isEqualTo("MODEL");
            assertThat(modelConfig.at("/model/model").asString())
                    .isEqualTo(System.getenv("DEEPSEEK_MODEL"));
            assertThat(modelConfig.at("/loopPolicy").asString()).isEqualTo("A1");
            assertThat(modelConfig.at("/budgetProfile/execution/maxModelAttempts").asInt())
                    .isBetween(1, 6);
            assertThat(modelConfig.at("/executionProfile/maxOutputTokens").asInt())
                    .isBetween(1, 3000);
        }
        var archive =
                objectMapper
                        .createObjectNode()
                        .put("schemaVersion", 1)
                        .put("origin", mode == AiMode.MODEL ? "MODEL_RUN" : "MOCK_RUN")
                        .put("title", fixture.path("title").asString())
                        .put("caseId", fixture.path("caseId").asString())
                        .put("parentSessionId", parentId);
        var shared = archive.putObject("shared");
        shared.put("question", lastQuestion(parent))
                .put("forkTurn", 1)
                .put("role", parent.path("targetRole").asString())
                .put(
                        "model",
                        mode == AiMode.MODEL
                                ? modelConfig.at("/model/model").asString()
                                : modelConfig.path("provider").asString())
                .put("promptVersion", modelConfig.path("prompt").asString())
                .put("modelConfig", InterviewRunStore.sha(parentRow.config()))
                .put("plan", parent.path("agent").path("plan").toString());
        shared.putArray("history");
        shared.putArray("historyReferences");
        var materials = shared.putArray("materials");
        materials.add(fixture.path("material"));
        var frozen = parent.at("/agent/training/question");
        materials
                .addObject()
                .put("id", question.id())
                .put("version", Integer.toString(question.version()))
                .put("text", frozen.toString());
        assertThat(lastQuestion(parent)).isEqualTo(question.question());
        assertThat(parent.path("agent").at("/training/question/referenceAnswer").asString())
                .isEqualTo(fixture.at("/material/text").asString());
        var branches = archive.putArray("branches");
        saveProgress(archive);
        String previousSession = null;
        String previousToken = null;
        for (var branch : fixture.path("branches")) {
            token = account("分支实验 " + branch.path("id").asString());
            owner = ownerId(token);
            var opening = acceptStart(config);
            runSuccessfully(opening);
            var branchRow = store.get(owner, opening);
            assertThat(branchRow.attempts()).as("fixed opening").isZero();
            String sessionId = branchRow.sessionId();
            assertThat(branchRow.config()).isEqualTo(parentRow.config());
            var start = session(sessionId);
            for (String field :
                    List.of(
                            "turns",
                            "agent",
                            "targetRole",
                            "difficulty",
                            "totalRounds",
                            "mode",
                            "jobSnapshot",
                            "resumeSnapshot"))
                assertThat(start.path(field)).as("frozen %s", field).isEqualTo(parent.path(field));
            assertThat(
                            performGet("/api/interviews/sessions/" + parentId, token)
                                    .getResponse()
                                    .getStatus())
                    .isIn(403, 404);
            if (previousSession != null) {
                assertThat(
                                performGet("/api/interviews/sessions/" + previousSession, token)
                                        .getResponse()
                                        .getStatus())
                        .isIn(403, 404);
                assertThat(
                                performGet("/api/interviews/sessions/" + sessionId, previousToken)
                                        .getResponse()
                                        .getStatus())
                        .isIn(403, 404);
            }
            previousSession = sessionId;
            previousToken = token;
            var saved =
                    branches.addObject()
                            .put("id", branch.path("id").asString())
                            .put("sessionId", sessionId);
            var turns = saved.putArray("turns");
            saveProgress(archive);
            for (var answer : branch.path("answers")) {
                boolean cancel =
                        cancelFirstBranch
                                && branch.path("id").asString().equals("A")
                                && turns.isEmpty();
                var turn =
                        playTurn(
                                sessionId,
                                branch.path("id").asString(),
                                turns.size() + 1,
                                answer.asString(),
                                cancel,
                                fixture.path("material"),
                                frozen);
                turns.add(turn);
                saved.put("status", turn.path("status").asString());
                saveProgress(archive);
                if (!turn.path("status").asString().equals("SUCCEEDED")) break;
                if (turn.at("/result/followUp").asString().isBlank()) break;
            }
        }
        token = parentToken;
        assertThat(session(parentId)).isEqualTo(parent);
        return archive;
    }

    private void saveProgress(JsonNode archive) throws Exception {
        if (evidenceDirectory == null) return;
        Path next = evidenceDirectory.resolve(currentCase + ".partial.tmp");
        Files.writeString(next, archive.toPrettyString());
        Files.move(
                next,
                evidenceDirectory.resolve(currentCase + ".partial.json"),
                StandardCopyOption.ATOMIC_MOVE,
                StandardCopyOption.REPLACE_EXISTING);
    }

    private void progress(
            String branch,
            int number,
            String id,
            String sessionId,
            String event,
            String state,
            int attempts)
            throws Exception {
        if (evidenceDirectory == null) return;
        var row =
                objectMapper
                        .createObjectNode()
                        .put("caseId", currentCase)
                        .put("branch", branch)
                        .put("turn", number)
                        .put("runId", id)
                        .put("sessionId", sessionId)
                        .put("event", event)
                        .put("status", state)
                        .put("attempts", attempts);
        Files.writeString(
                evidenceDirectory.resolve("progress.jsonl"), row + "\n", StandardOpenOption.APPEND);
    }

    private ObjectNode playTurn(
            String sessionId,
            String branchId,
            int number,
            String answer,
            boolean cancel,
            JsonNode material,
            JsonNode question)
            throws Exception {
        var before = session(sessionId);
        String key = "replay-turn-" + number;
        String id = acceptAnswer(sessionId, key, number, answer);
        progress(branchId, number, id, sessionId, "accepted", "ACCEPTED", 0);
        if (cancel) {
            assertThat(
                            performPost("/api/interview-runs/" + id + "/cancel", Map.of(), token)
                                    .getResponse()
                                    .getStatus())
                    .isEqualTo(200);
        } else {
            if (evidenceDirectory != null && recordCandidates())
                observeRejections(id, branchId, number);
            run(id);
        }
        var row = store.get(owner, id);
        String deferredReason = null;
        if (!row.terminal() && mode == AiMode.MODEL) {
            // An ambiguous transport failure can schedule a later retry. Preserve it without
            // initiating another send.
            deferredReason =
                    jdbc
                            .queryForList(
                                    "SELECT error_code FROM interview_model_attempts WHERE run_id=? ORDER BY ordinal DESC LIMIT 1",
                                    String.class,
                                    id)
                            .stream()
                            .filter(java.util.Objects::nonNull)
                            .findFirst()
                            .orElse("DEFERRED");
            assertThat(
                            performPost("/api/interview-runs/" + id + "/cancel", Map.of(), token)
                                    .getResponse()
                                    .getStatus())
                    .isEqualTo(200);
            row = store.get(owner, id);
        }
        progress(branchId, number, id, sessionId, "worker-returned", row.status(), row.attempts());
        assertThat(row.terminal()).isTrue();
        assertThat(acceptAnswer(sessionId, key, number, answer)).isEqualTo(id);
        var turn =
                objectMapper
                        .createObjectNode()
                        .put("runId", id)
                        .put("answer", answer)
                        .put("question", lastQuestion(before));
        var events = turn.putArray("trace");
        if (deferredReason != null) events.add("首次执行进入重试等待，本次实验取消后续调度 · " + deferredReason);
        for (var e : store.events(owner, id, 0))
            events.add(e.seq() + " · " + e.type() + " · " + e.message());
        var trace = store.trace(owner, id, false);
        for (var step : trace.steps()) events.add(objectMapper.writeValueAsString(step));
        events.add("工具实际执行 " + trace.actualExecutions() + " 次，缓存命中 " + trace.cacheHits() + " 次");
        if (!row.status().equals("SUCCEEDED")) {
            String reason = row.error() == null ? row.status() : row.status() + " · " + row.error();
            if (deferredReason != null) reason += " · " + deferredReason;
            return turn.put("status", "FAILED").put("error", reason);
        }
        var after = session(sessionId);
        assertThat(after.at("/agent/evaluations").size()).isEqualTo(number);
        var decision = after.at("/agent/evaluations/" + (number - 1) + "/decision");
        var evaluation = after.at("/agent/evaluations/" + (number - 1));
        turn.put("status", "SUCCEEDED");
        var result =
                turn.putObject("result")
                        .put("gap", decision.path("gap").asString())
                        .put("reason", decision.path("reason").asString())
                        .put(
                                "followUp",
                                after.path("state").asString().equals("FINISHED")
                                        ? ""
                                        : lastQuestion(after));
        var dialogue = after.path("turns");
        var feedback = dialogue.path(dialogue.size() - 2);
        assertThat(feedback.path("speaker").asString()).isEqualTo("system");
        result.put("feedback", feedback.path("content").asString());
        if (trace.stopReason() != null) result.put("stopReason", trace.stopReason());
        var citations = result.putArray("citations");
        var assessment = evaluation.path("assessment");
        for (var evidence : assessment.path("evidence"))
            addCommittedCitation(
                    citations, evidence, sessionId, number, answer, material, question);
        for (var evidence : assessment.at("/detail/evidence"))
            addCommittedCitation(
                    citations, evidence, sessionId, number, answer, material, question);
        if (mode == AiMode.MODEL) {
            for (var revision : after.at("/agent/planningRevisions")) {
                if (revision.path("afterRound").asInt() != number) continue;
                for (var candidate : revision.path("candidates")) {
                    if (!candidate.path("intentKey").equals(revision.path("selectedIntentKey")))
                        continue;
                    var gap = candidate.path("gap");
                    if (gap.path("sourceId").asString().equals(sessionId + ":answer:" + number))
                        addSpan(
                                citations,
                                "answer",
                                answer,
                                gap.path("offsetStart").asInt(),
                                gap.path("offsetEnd").asInt(),
                                gap.path("quote").asString());
                }
            }
        }
        String quote = decision.path("evidence").asString("");
        if (!quote.isBlank()) {
            int offset = answer.indexOf(quote);
            assertThat(offset).isNotNegative();
            // A text-only receipt cannot identify which repeated occurrence the decision used.
            if (answer.indexOf(quote, offset + 1) >= 0
                    || Character.isHighSurrogate(quote.charAt(quote.length() - 1))) return turn;
            addSpan(citations, "answer", answer, offset, offset + quote.length(), quote);
        }
        return turn;
    }

    private static boolean recordCandidates() {
        return "true".equals(System.getenv("BRANCH_REPLAY_RECORD_CANDIDATES"));
    }

    /** Record the exception before the production validation stage handles its single repair. */
    private void observeRejections(String runId, String branch, int round) {
        org.mockito.Mockito.doAnswer(
                        invocation -> {
                            try {
                                return invocation.callRealMethod();
                            } catch (InterviewReviewRejected rejected) {
                                try {
                                    recordRejection(runId, branch, round, rejected);
                                } catch (Exception diagnosticFailure) {
                                    // Losing optional diagnostic I/O must never change whether a
                                    // business answer commits.
                                    System.err.println(
                                            "Could not save rejection evidence for run "
                                                    + runId
                                                    + " ("
                                                    + diagnosticFailure.getClass().getSimpleName()
                                                    + ")");
                                }
                                throw rejected;
                            }
                        })
                .when(telemetry)
                .observe(
                        org.mockito.ArgumentMatchers.eq(AgentTelemetry.Stage.VALIDATE),
                        org.mockito.ArgumentMatchers.any());
    }

    private void recordRejection(
            String runId, String branch, int round, InterviewReviewRejected rejected)
            throws Exception {
        var row = store.get(owner, runId);
        var checkpoint = objectMapper.readTree(row.checkpoint());
        var attempt =
                jdbc.queryForMap(
                        "SELECT attempt_id,ordinal,budget_phase FROM interview_model_attempts "
                                + "WHERE run_id=? ORDER BY ordinal DESC LIMIT 1",
                        runId);
        var event =
                objectMapper
                        .createObjectNode()
                        .put("caseId", currentCase)
                        .put("branch", branch)
                        .put("round", round)
                        .put("runId", runId)
                        .put("attemptId", attempt.get("attempt_id").toString())
                        .put("ordinal", ((Number) attempt.get("ordinal")).intValue())
                        .put("phase", attempt.get("budget_phase").toString())
                        .put("status", "REJECTED_CANDIDATE")
                        .put("reason", rejected.reason().name())
                        .put("fieldPath", rejected.fieldPath())
                        .put("message", rejected.getMessage())
                        .put(
                                "candidateContentSha256",
                                Sha256.hex(checkpoint.at("/response/content").asString("")));
        event.set("repairFeedback", objectMapper.readTree(rejected.repairFeedback()));
        var frames = event.putArray("validatorStack");
        for (var frame : rejected.getStackTrace()) {
            if (frame.getClassName().startsWith("cn.edu.whu.zhizhida.interview.")
                    || frame.getClassName().startsWith("cn.edu.whu.zhizhida.evaluation.")) {
                frames.add(
                        frame.getClassName()
                                + "."
                                + frame.getMethodName()
                                + ":"
                                + frame.getLineNumber());
                if (frames.size() == 5) break;
            }
        }
        var inputs = event.putObject("checkpoint");
        for (String publicField :
                List.of(
                        "stage",
                        "outputPhase",
                        "repaired",
                        "actionRepaired",
                        "evidenceRevised",
                        "evidenceReview")) {
            if (checkpoint.has(publicField)) inputs.set(publicField, checkpoint.get(publicField));
        }
        Files.writeString(
                evidenceDirectory.resolve("validation.jsonl"),
                event + "\n",
                StandardOpenOption.APPEND);
    }

    private void addCommittedCitation(
            ArrayNode output,
            JsonNode evidence,
            String sessionId,
            int round,
            String answer,
            JsonNode material,
            JsonNode question) {
        if (!"VALID".equals(evidence.path("validity").asString())
                || !"RAW_UTF16".equals(evidence.path("normalizationVersion").asString())) return;
        String sourceId = evidence.path("sourceId").asString();
        String id, text;
        if ("ANSWER_SELF_REPORT".equals(evidence.path("sourceType").asString())
                && sourceId.equals(sessionId + ":answer:" + round)
                && Sha256.hex(answer).equals(evidence.path("sourceVersion").asString())) {
            id = "answer";
            text = answer;
        } else if ("QUESTION_REFERENCE".equals(evidence.path("sourceType").asString())
                && sourceId.equals(question.path("id").asString())
                && evidence.path("sourceVersion")
                        .asString()
                        .equals(Integer.toString(question.path("version").asInt()))) {
            id = material.path("id").asString();
            text = material.path("text").asString();
        } else return;
        if (evidence.path("ownerId").asLong() != owner
                || !Sha256.hex(text).equals(evidence.path("sourceHash").asString())) return;
        addSpan(
                output,
                id,
                text,
                evidence.path("offsetStart").asInt(),
                evidence.path("offsetEnd").asInt(),
                evidence.path("quote").asString());
    }

    private void addSpan(
            ArrayNode output, String id, String text, int start, int end, String quote) {
        if (quote.isBlank()
                || start < 0
                || end <= start
                || end > text.length()
                || !text.substring(start, end).equals(quote)) return;
        var span =
                objectMapper
                        .createObjectNode()
                        .put("sourceId", id)
                        .put("start", start)
                        .put("end", end)
                        .put("quote", quote);
        for (var existing : output) if (existing.equals(span)) return;
        output.add(span);
    }

    private JsonNode session(String id) throws Exception {
        var response = performGet("/api/interviews/sessions/" + id, token).getResponse();
        assertThat(response.getStatus()).isEqualTo(200);
        return objectMapper.readTree(response.getContentAsByteArray()).path("data");
    }

    private static String lastQuestion(JsonNode session) {
        var turns = session.path("turns");
        var last = turns.path(turns.size() - 1);
        assertThat(last.path("speaker").asString()).isEqualTo("interviewer");
        return last.path("content").asString();
    }

    /** Only the disposable database receives this first-turn question and its frozen source. */
    private QuestionSnapshot seedQuestion(JsonNode fixture) {
        String key =
                InterviewRunStore.sha(
                        objectMapper.writeValueAsString(
                                List.of(
                                        fixture.path("question"),
                                        fixture.path("role"),
                                        fixture.path("material"))));
        var question =
                new QuestionSnapshot(
                        "replay-" + key.substring(0, 48),
                        1,
                        fixture.path("role").asString(),
                        fixture.path("question").asString(),
                        "RELIABILITY",
                        "reliability",
                        cn.edu.whu.zhizhida.interview.api.InterviewDifficulty.STANDARD,
                        List.of("消息幂等"),
                        List.of("消息标识", "订单状态变更", "故障演练"),
                        fixture.at("/material/text").asString(),
                        List.of("未说明判重依据", "未验证重复投递的结果"),
                        List.of("你怎样确认订单只变更了一次？", "发生消费中断后如何验证？"),
                        "ORIGINAL",
                        null,
                        null);
        var existing =
                jdbc.queryForList(
                        "SELECT content_json FROM question_bank_versions WHERE question_id=? AND version=1",
                        String.class,
                        question.id());
        if (!existing.isEmpty()) {
            assertThat(objectMapper.readTree(existing.getFirst()))
                    .isEqualTo(objectMapper.valueToTree(question));
            return question;
        }
        jdbc.update(
                """
                INSERT INTO question_bank(id,title,question,topic,competency_id,difficulty,tags_json,key_points_json,
                  reference_answer,common_mistakes_json,follow_ups_json,source_type)
                VALUES (?,?,?,'RELIABILITY','reliability','STANDARD',?,?,?,?,?,'ORIGINAL')
                """,
                question.id(),
                question.title(),
                question.question(),
                objectMapper.writeValueAsString(question.tags()),
                objectMapper.writeValueAsString(question.keyPoints()),
                question.referenceAnswer(),
                objectMapper.writeValueAsString(question.commonMistakes()),
                objectMapper.writeValueAsString(question.followUps()));
        jdbc.update(
                "INSERT INTO question_bank_versions(question_id,version,content_json,change_note) VALUES (?,1,?,?)",
                question.id(),
                objectMapper.writeValueAsString(question),
                "冻结分支实验材料");
        return question;
    }
}
