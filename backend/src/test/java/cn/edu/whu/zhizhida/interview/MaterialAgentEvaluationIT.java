package cn.edu.whu.zhizhida.interview;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.anyList;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.Mockito.doAnswer;

import cn.edu.whu.zhizhida.ai.api.AiMode;
import cn.edu.whu.zhizhida.interview.api.InterviewMaterialAnalysisAccess;
import cn.edu.whu.zhizhida.interview.api.InterviewMode;
import cn.edu.whu.zhizhida.interview.api.InterviewPlanningContext;
import cn.edu.whu.zhizhida.interview.api.InterviewRun;
import cn.edu.whu.zhizhida.interview.api.InterviewSession;
import cn.edu.whu.zhizhida.interview.api.InterviewState;
import cn.edu.whu.zhizhida.interview.api.InterviewTraining;
import cn.edu.whu.zhizhida.interview.api.KnowledgeSnapshot;
import cn.edu.whu.zhizhida.interview.domain.InterviewAgentPolicy;
import cn.edu.whu.zhizhida.interview.execution.InterviewRunStore;
import cn.edu.whu.zhizhida.interview.execution.InterviewShadowReviews;
import cn.edu.whu.zhizhida.knowledge.KnowledgeMaterialAnalysis;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.util.ArrayList;
import java.util.EnumSet;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicBoolean;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.springframework.test.context.bean.override.mockito.MockitoSpyBean;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * Controlled experiment. Only the frozen opening and feature assignment are supplied by the
 * harness.
 */
@SpringBootTest(
        webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT,
        properties = {
            "interview.runs.worker-enabled=false",
            "interview.material-analysis.enabled=true",
            "interview.agent.adaptive-routing-enabled=true",
            "interview.runs.loop-policy=A1",
            "interview.shadow-review.enabled=true",
            "interview.shadow-review.control-percent=100",
            "knowledge.material-analysis.enabled=true",
            "knowledge.material-analysis.worker-enabled=false",
            "spring.test.mockmvc.print=none",
            "app.redis.namespace=${APP_REDIS_NAMESPACE:zhizhida:material-agent-test}"
        })
@EnabledIfEnvironmentVariable(named = "MATERIAL_EVAL_OUTPUT", matches = ".+")
class MaterialAgentEvaluationIT extends InterviewRunScenario {
    @Autowired InterviewSessionRepository sessions;
    @Autowired InterviewRunModel model;
    @Autowired KnowledgeMaterialAnalysis analyser;
    @Autowired InterviewShadowReviews shadow;
    @Autowired JdbcTemplate jdbc;
    @Autowired AiMode mode;
    @MockitoSpyBean InterviewMaterialAnalysisAccess material;
    private Path results;

    @DynamicPropertySource
    static void provider(DynamicPropertyRegistry properties) {
        if (!diveHash().isBlank()) {
            properties.add("interview.follow-up-goals.enabled", () -> false);
            // 固定首问始终由 projectOpening 生成相同的三项计划。基线关闭后加的项目提示与目标复核。
            properties.add(
                    "interview.agent.project-deep-dive-enabled",
                    () -> !Boolean.getBoolean("materialEval.routingOnly"));
        }
        String goalFixtureSha = System.getenv("MATERIAL_EVAL_GOAL_FIXTURE_SHA256");
        if (goalFixtureSha != null && !goalFixtureSha.isBlank())
            properties.add(
                    "interview.follow-up-goals.enabled",
                    () -> System.getenv("FOLLOW_UP_GOALS_ENABLED"));
        if (!"true".equals(System.getenv("RUN_REAL_AGENT_EVAL"))) return;
        var proxy = URI.create(System.getenv("DEEPSEEK_BASE_URL"));
        if (!"http".equals(proxy.getScheme())
                || !"127.0.0.1".equals(proxy.getHost())
                || proxy.getPort() < 1
                || proxy.getRawUserInfo() != null
                || proxy.getRawQuery() != null
                || proxy.getRawFragment() != null
                || !List.of("", "/").contains(proxy.getRawPath()))
            throw new IllegalArgumentException(
                    "Material experiment requires its loopback budget proxy");
        properties.add("ai.provider", () -> "deepseek");
        properties.add("ai.api-key", () -> System.getenv("DEEPSEEK_API_KEY"));
        properties.add("ai.deepseek.base-url", proxy::toString);
        properties.add("ai.deepseek.model", () -> System.getenv("DEEPSEEK_MODEL"));
        properties.add("ai.deepseek.thinking", () -> "disabled");
    }

    @Test
    void recordsActualCommittedResultsAndControlArms() throws Exception {
        var root = Path.of("..", "outputs", "material-agent").toRealPath();
        var dir = Path.of(System.getenv("MATERIAL_EVAL_OUTPUT")).toRealPath();
        assertThat(dir.getParent()).isEqualTo(root);
        String caseId = System.getProperty("materialEval.case");
        assertThat(caseId).matches("[a-z0-9-]+");
        var registered =
                objectMapper.readTree(
                        Path.of("..", "docs", "evidence", "material-agent", "cases.json").toFile());
        JsonNode fixture = null;
        for (var row : registered.path("cases"))
            if (caseId.equals(row.path("id").asString())) fixture = row;
        assertThat(fixture).isNotNull();
        results = Files.createFile(dir.resolve(caseId + ".jsonl"));
        boolean orderReplay = caseId.equals("order-idempotency");
        boolean toolOnly = Boolean.getBoolean("materialEval.toolOnly");
        var topic =
                toolOnly && orderReplay
                        ? InterviewTraining.Topic.CONCURRENCY
                        : InterviewTraining.Topic.PROJECT;
        var goalFixture = orderGoalFixture(caseId);
        var dive = diveHash().isBlank() ? null : deepDiveFixture();
        var factCard =
                orderReplay && toolOnly && goalFixture == null && dive == null
                        ? supplementalOrderFacts()
                        : null;
        boolean compareVisibility = factCard != null && Boolean.getBoolean("materialEval.adaptive");
        var arms =
                dive != null
                        ? List.of("PROJECT", "NATURAL")
                        : toolOnly
                                ? List.of("ANALYSIS_OFF", "ANALYSIS_ON")
                                : List.of("FIXED", "ANALYSIS_OFF", "ANALYSIS_ON");
        var started =
                objectMapper
                        .createObjectNode()
                        .put("kind", "START")
                        .put("caseId", caseId)
                        .put("mode", mode.name())
                        .put("trainingTopic", topic.name());
        started.set("config", objectMapper.readTree(model.configuration()));
        started.set("arms", objectMapper.valueToTree(arms));
        if (compareVisibility) {
            assertThat(model.followUpGoalsEnabled()).isFalse();
            started.put("goalPolicyEnabled", false).put("sharedAnalysis", true);
        }
        if (dive != null) {
            assertThat(goalFixture).isNull();
            assertThat(model.followUpGoalsEnabled()).isFalse();
            started.put("deepDiveSha256", diveHash()).put("goalPolicyEnabled", false);
        }
        if (factCard != null) {
            started.put(
                    "orderRoundTwoSha256", System.getenv("MATERIAL_EVAL_ORDER_ROUND_TWO_SHA256"));
            started.put(
                    "orderRoundTwoVersion",
                    Integer.parseInt(System.getenv("MATERIAL_EVAL_ORDER_ROUND_TWO_VERSION")));
        }
        if (goalFixture != null) {
            assertThat(toolOnly).isTrue();
            started.put("goalFixtureSha256", System.getenv("MATERIAL_EVAL_GOAL_FIXTURE_SHA256"));
            started.put(
                    "goalPolicyEnabled",
                    Boolean.parseBoolean(System.getenv("FOLLOW_UP_GOALS_ENABLED")));
        }
        append(started);
        var docs = new ArrayList<KnowledgeSnapshot>();
        for (var input : fixture.path("materials")) docs.add(upload(input));
        List<KnowledgeSnapshot> frozenDocs = List.copyOf(docs);

        var enabled = new AtomicBoolean();
        doAnswer(invocation -> enabled.get() ? invocation.callRealMethod() : List.of())
                .when(material)
                .find(anyLong(), anyList());
        var pairPath = "/api/knowledge/material-analyses";
        var requested =
                performPost(
                        pairPath,
                        Map.of(
                                "leftDocumentId",
                                docs.get(0).id(),
                                "rightDocumentId",
                                docs.get(1).id()),
                        token);
        var request = objectMapper.valueToTree(parseJsonResult(requested)).path("data");
        append(
                objectMapper
                        .createObjectNode()
                        .put("kind", "ANALYSIS_REQUEST")
                        .put("httpStatus", requested.getResponse().getStatus())
                        .set("data", request));
        String analysisId = request.path("id").asString();
        boolean analysisReady = false;
        if (!analysisId.isBlank()) {
            analyser.processNext();
            var result = performGet(pairPath + "/" + analysisId, token);
            var analysis = objectMapper.valueToTree(parseJsonResult(result)).path("data");
            append(
                    objectMapper
                            .createObjectNode()
                            .put("kind", "ANALYSIS")
                            .put("httpStatus", result.getResponse().getStatus())
                            .set("data", analysis));
            if (result.getResponse().getStatus() == 200
                    && "READY".equals(analysis.path("status").asString())) {
                enabled.set(true);
                analysisReady = !material.find(owner, frozenDocs).isEmpty();
            }
        }

        if (dive != null) {
            var natural = DeepDiveNaturalStart.open(this, objectMapper, frozenDocs, analysisReady);
            append(natural.output());
            if (natural.session() != null) {
                playPair(
                        natural.session(),
                        "order",
                        "NATURAL",
                        dive.path("natural").path("answer").asString(),
                        dive.path("natural").path("supplement").asString(),
                        frozenDocs);
            } else {
                for (int round = 1; round <= 2; round++)
                    append(skipped("order", "NATURAL", round, "NO_COMMITTED_OPENING"));
            }
            enabled.set(false);
            for (var scenario : dive.path("topics"))
                for (String variant : List.of("base", "paraphrase", "changed")) {
                    var facts = scenario.path(variant.equals("changed") ? "changed" : "base");
                    String branchId = scenario.path("id").asString() + "/" + variant;
                    String answer =
                            facts.path(variant.equals("paraphrase") ? "paraphrase" : "answer")
                                    .asString();
                    playPair(
                            projectOpening(scenario),
                            branchId,
                            "PROJECT",
                            answer,
                            facts.path("supplement").asString(),
                            List.of());
                }
            return;
        }

        String branchFilter = System.getProperty("materialEval.branch", "");
        var selectedBranches =
                branchFilter.isBlank() ? Set.<String>of() : Set.of(branchFilter.split(","));
        var branches = (goalFixture == null ? fixture : goalFixture).path("branches");
        for (var branch : branches) {
            String branchId = branch.path("id").asString();
            if (!selectedBranches.isEmpty() && !selectedBranches.contains(branchId)) continue;
            var followUp = orderReplay && goalFixture == null ? orderFacts(branch, factCard) : null;
            String experimentSecondAnswer =
                    goalFixture == null
                            ? ""
                            : goalFixture.path("equivalentSecondAnswer").asString();
            boolean secondAnswerAvailable =
                    goalFixture == null || branch.hasNonNull("expectedSecondGoal");
            var secondTurns = new HashMap<String, ObjectNode>();
            for (String arm : arms) {
                boolean analysisOn = arm.equals("ANALYSIS_ON");
                boolean needsRoundTwo = orderReplay && !arm.equals("FIXED");
                if (analysisOn && mode == AiMode.MODEL && !analysisReady) {
                    append(
                            goalOutcome(
                                    skipped(branchId, arm, 1, "ANALYSIS_NOT_READY"),
                                    goalFixture,
                                    branch));
                    if (needsRoundTwo) {
                        var skip =
                                goalOutcome(
                                        skipped(
                                                branchId,
                                                arm,
                                                2,
                                                secondAnswerAvailable
                                                        ? "ANALYSIS_NOT_READY"
                                                        : "NO_FROZEN_SECOND_ANSWER"),
                                        goalFixture,
                                        branch);
                        secondTurns.put(arm, skip);
                        append(skip);
                    }
                    continue;
                }

                enabled.set(analysisOn);
                var opening = seed(fixture, frozenDocs, topic);
                var firstTurn = play(opening, branchId, arm, 1, branch.path("answer").asString());
                if (compareVisibility)
                    DeepDiveNaturalStart.recordHandoff(this, objectMapper, firstTurn, frozenDocs);
                append(goalOutcome(firstTurn, goalFixture, branch));
                if (!needsRoundTwo) continue;

                ObjectNode secondTurn;
                if (!secondAnswerAvailable) {
                    secondTurn = skipped(branchId, arm, 2, "NO_FROZEN_SECOND_ANSWER");
                } else if (!succeeded(firstTurn)) {
                    secondTurn = skipped(branchId, arm, 2, "FIRST_ROUND_NOT_COMMITTED");
                } else if (goalFixture != null) {
                    if (canAnswerOrderGoal(firstTurn, branch)) {
                        secondTurn =
                                play(
                                        sessions.findById(owner, opening.sessionId()).orElseThrow(),
                                        branchId,
                                        arm,
                                        2,
                                        experimentSecondAnswer);
                    } else {
                        secondTurn = skipped(branchId, arm, 2, "NO_MATCHING_FROZEN_FACTS");
                    }
                } else {
                    String question = firstTurn.path("nextQuestion").asString();
                    var targets =
                            followUp.targets()
                                            .contains(
                                                    OrderReplayFollowUps.Target
                                                            .CONCURRENT_DEDUPLICATION)
                                    ? OrderReplayFollowUps.concurrentTargets(question)
                                    : OrderReplayFollowUps.targets(branchId, question);
                    if (targets.isEmpty() || !followUp.targets().containsAll(targets)) {
                        secondTurn = skipped(branchId, arm, 2, "NO_MATCHING_FROZEN_FACTS");
                    } else {
                        secondTurn =
                                play(
                                        sessions.findById(owner, opening.sessionId()).orElseThrow(),
                                        branchId,
                                        arm,
                                        2,
                                        followUp.answer());
                        secondTurn.set("followUpTargets", objectMapper.valueToTree(targets));
                    }
                }
                if (compareVisibility)
                    DeepDiveNaturalStart.recordHandoff(this, objectMapper, secondTurn, frozenDocs);
                goalOutcome(secondTurn, goalFixture, branch);
                secondTurns.put(arm, secondTurn);
                append(secondTurn);
            }
            if (orderReplay)
                append(
                        pairStatus(
                                branchId,
                                secondTurns,
                                goalFixture == null ? followUp.answer() : experimentSecondAnswer));
        }
        if (orderReplay && !toolOnly && mode == AiMode.MODEL) {
            shadow.processNext();
            append(
                    objectMapper
                            .createObjectNode()
                            .put("kind", "SHADOW_REVIEW")
                            .set(
                                    "data",
                                    objectMapper.valueToTree(
                                            jdbc.queryForList(
                                                    "SELECT"
                                                            + " run_id,trigger_kind,status,failure_code,usage_status,total_tokens,elapsed_ms,verdict_json"
                                                            + " FROM interview_shadow_reviews WHERE"
                                                            + " owner_id=? AND started_at IS NOT NULL",
                                                    owner))));
        }
    }

    private static String diveHash() {
        return System.getenv().getOrDefault("MATERIAL_EVAL_DEEP_DIVE_SHA256", "");
    }

    private JsonNode deepDiveFixture() throws Exception {
        String raw =
                Files.readString(
                        Path.of("..", "docs", "evidence", "material-agent", "deep-dive-v1.json"));
        assertThat(InterviewRunStore.sha(raw)).isEqualTo(diveHash());
        var fixture = objectMapper.readTree(raw);
        assertThat(fixture.path("mode").asString()).isEqualTo("PROJECT_DEEP_DIVE");
        assertThat(fixture.path("topics")).hasSize(3);
        assertThat(fixture.path("totalRounds").asInt()).isEqualTo(6);
        return fixture;
    }

    // 固定首问只注入项目简介，不把参考目标、分组标签或补答提前放进模型上下文。
    private InterviewSession projectOpening(JsonNode topic) {
        var policy = new InterviewAgentPolicy();
        var project = InterviewMode.PROJECT_DEEP_DIVE;
        String summary = topic.path("summary").asString();
        var materials = new InterviewPlanningContext("", List.of(), List.of(), List.of(), summary);
        var base = policy.plan(project, 6, materials, mode == AiMode.MODEL ? "deepseek" : "mock");
        var plan = policy.adaptivePlan(base, project, 6, true);
        assertThat(base.plan()).hasSize(5);
        assertThat(plan.plan()).hasSize(3);
        assertThat(plan.version()).isEqualTo(InterviewAgentPolicy.ADAPTIVE_VERSION);
        var session =
                new InterviewSession(
                        UUID.randomUUID().toString(),
                        "Java 后端",
                        null,
                        summary,
                        null,
                        null,
                        "",
                        project,
                        6,
                        null,
                        InterviewState.WAITING_ANSWER,
                        1,
                        List.of(
                                new InterviewSession.InterviewTurn(
                                        "interviewer", topic.path("question").asString())),
                        null,
                        plan);
        sessions.save(owner, session);
        return session;
    }

    private void playPair(
            InterviewSession session,
            String branch,
            String arm,
            String answer,
            String supplement,
            List<KnowledgeSnapshot> docs)
            throws Exception {
        assertThat(answer).isNotBlank();
        assertThat(supplement).isNotBlank();
        for (int round = 1; round <= 2; round++) {
            var turn = play(session, branch, arm, round, round == 1 ? answer : supplement);
            var route =
                    new InterviewAgentPolicy()
                            .routing(session.agent(), round, session.totalRounds());
            turn.put("planSize", session.agent().plan().size())
                    .put("totalRounds", session.totalRounds())
                    .put("followUpBudget", route.followUpBudget());
            turn.set("allowedActions", objectMapper.valueToTree(route.allowedActions()));
            if (arm.equals("NATURAL"))
                DeepDiveNaturalStart.recordHandoff(this, objectMapper, turn, docs);
            assertThat(turn.at("/evaluation/followUpGoals").isObject()).isFalse();
            if (succeeded(turn)) {
                var saved = sessions.findById(owner, session.sessionId()).orElseThrow();
                var revision = saved.agent().planningRevisions().getLast();
                if (revision.goalReview() != null)
                    turn.set("goalReview", objectMapper.valueToTree(revision.goalReview()));
            }
            append(turn);
            if (round == 1 && !succeeded(turn)) {
                append(skipped(branch, arm, 2, "FIRST_ROUND_NOT_COMMITTED"));
                break;
            }
            if (round == 1) session = sessions.findById(owner, session.sessionId()).orElseThrow();
        }
    }

    private JsonNode orderGoalFixture(String caseId) throws Exception {
        String sha = System.getenv("MATERIAL_EVAL_GOAL_FIXTURE_SHA256");
        if (sha == null || sha.isBlank()) return null;
        String raw =
                Files.readString(
                        Path.of(
                                "..",
                                "docs",
                                "evidence",
                                "material-agent",
                                "order-follow-up-goals-v1.json"));
        assertThat(sha).isEqualTo(InterviewRunStore.sha(raw));
        var fixture = objectMapper.readTree(raw);
        assertThat(fixture.path("version").asInt()).isEqualTo(1);
        assertThat(fixture.path("partition").asString()).isEqualTo("development");
        assertThat(fixture.path("caseId").asString()).isEqualTo(caseId);
        assertThat(fixture.path("equivalentSecondAnswer").asString()).isNotBlank();
        return fixture;
    }

    private ObjectNode goalOutcome(ObjectNode turn, JsonNode goalFixture, JsonNode branch) {
        if (goalFixture == null) return turn;
        String expected =
                branch.path(
                                turn.path("round").asInt() == 1
                                        ? "expectedFirstGoal"
                                        : "expectedSecondGoal")
                        .asString(null);
        String actual =
                turn.path("evaluation").path("followUpGoals").path("selectedGoalId").asString(null);
        turn.put("group", branch.path("group").asString());
        turn.put("expectedGoalId", expected);
        turn.put("committedGoalId", actual);
        if (expected != null) turn.put("goalMatchesExpectation", expected.equals(actual));
        return turn;
    }

    private boolean canAnswerOrderGoal(JsonNode firstTurn, JsonNode branch) {
        String goal = firstTurn.path("committedGoalId").asString(null);
        if (goal != null) return goal.equals(branch.path("expectedFirstGoal").asString());
        return OrderReplayFollowUps.asksAfterCommitRecovery(
                firstTurn.path("nextQuestion").asString());
    }

    private JsonNode supplementalOrderFacts() throws Exception {
        String version = System.getenv("MATERIAL_EVAL_ORDER_ROUND_TWO_VERSION");
        assertThat(version).isIn("1", "2", "3");
        String raw =
                Files.readString(
                        Path.of(
                                "..",
                                "docs",
                                "evidence",
                                "material-agent",
                                "order-round-two-v" + version + ".json"));
        assertThat(System.getenv("MATERIAL_EVAL_ORDER_ROUND_TWO_SHA256"))
                .isEqualTo(InterviewRunStore.sha(raw));
        var card = objectMapper.readTree(raw);
        assertThat(card.path("version").asInt()).isEqualTo(Integer.parseInt(version));
        assertThat(card.path("caseId").asString()).isEqualTo("order-idempotency");
        return card.path("branches");
    }

    private record RoundTwoFacts(String answer, Set<OrderReplayFollowUps.Target> targets) {}

    private RoundTwoFacts orderFacts(JsonNode branch, JsonNode factCard) {
        String branchId = branch.path("id").asString();
        if (factCard == null) {
            return new RoundTwoFacts(
                    branch.path("followUpFacts").asString(),
                    Set.of(
                            branchId.equals("A")
                                    ? OrderReplayFollowUps.Target.REDIS_AND_DATABASE_WRITE_ORDER
                                    : OrderReplayFollowUps.Target.AFTER_COMMIT_REDELIVERY));
        }
        var entry = factCard.path(branchId);
        var targets = EnumSet.noneOf(OrderReplayFollowUps.Target.class);
        for (var goal : entry.path("goals"))
            targets.add(OrderReplayFollowUps.Target.valueOf(goal.asString()));
        assertThat(targets).isNotEmpty();
        String answer = entry.path("answer").asString();
        assertThat(answer).isNotBlank();
        return new RoundTwoFacts(answer, targets);
    }

    private ObjectNode skipped(String branch, String arm, int round, String reason) {
        return objectMapper
                .createObjectNode()
                .put("kind", "TURN_NOT_RUN")
                .put("branch", branch)
                .put("arm", arm)
                .put("round", round)
                .put("reason", reason);
    }

    private ObjectNode pairStatus(
            String branch, Map<String, ObjectNode> secondTurns, String frozenFacts) {
        var off = secondTurns.get("ANALYSIS_OFF");
        var on = secondTurns.get("ANALYSIS_ON");
        boolean bothCommitted = succeeded(off) && succeeded(on);
        boolean sameFacts =
                bothCommitted
                        && !frozenFacts.isBlank()
                        && frozenFacts.equals(off.path("answer").asString())
                        && frozenFacts.equals(on.path("answer").asString());
        var result =
                objectMapper
                        .createObjectNode()
                        .put("kind", "TWO_ROUND_PAIR")
                        .put("branch", branch)
                        .put("status", sameFacts ? "PAIRED" : "UNPAIRED");
        if (!bothCommitted) result.put("reason", "ROUND_TWO_NOT_COMMITTED_ON_BOTH_ARMS");
        else if (!sameFacts) result.put("reason", "ROUND_TWO_FACTS_DIFFER");
        if (sameFacts) result.put("roundTwoFactsSha256", InterviewRunStore.sha(frozenFacts));
        result.set("off", roundTwoStatus(off));
        result.set("on", roundTwoStatus(on));
        return result;
    }

    private JsonNode roundTwoStatus(JsonNode outcome) {
        var summary = objectMapper.createObjectNode();
        for (String key :
                List.of(
                        "kind",
                        "status",
                        "reason",
                        "error",
                        "runId",
                        "followUpTargets",
                        "expectedGoalId",
                        "committedGoalId",
                        "goalMatchesExpectation"))
            if (outcome.has(key)) summary.set(key, outcome.path(key));
        return summary;
    }

    private boolean succeeded(JsonNode turn) {
        return "SUCCEEDED".equals(turn.path("status").asString());
    }

    private KnowledgeSnapshot upload(JsonNode input) throws Exception {
        var saved =
                performPost(
                        "/api/knowledge/documents",
                        Map.of(
                                "title",
                                input.path("title").asString(),
                                "content",
                                input.path("text").asString()),
                        token);
        assertThat(saved.getResponse().getStatus()).isEqualTo(200);
        var row =
                objectMapper
                        .readTree(saved.getResponse().getContentAsString(StandardCharsets.UTF_8))
                        .path("data");
        String text = row.path("content").asString();
        var excerpts = new ArrayList<KnowledgeSnapshot.Excerpt>();
        for (var chunk : row.path("chunks"))
            excerpts.add(
                    new KnowledgeSnapshot.Excerpt(
                            chunk.path("id").asString(),
                            chunk.path("heading").asString(),
                            chunk.path("startLine").asInt(),
                            chunk.path("endLine").asInt(),
                            chunk.path("content").asString()));
        return new KnowledgeSnapshot(
                row.path("id").asString(),
                row.path("title").asString(),
                row.path("sourceName").asString(),
                row.path("version").asInt(),
                InterviewRunStore.sha(text),
                text,
                List.copyOf(excerpts));
    }

    private InterviewSession seed(
            JsonNode fixture, List<KnowledgeSnapshot> docs, InterviewTraining.Topic topic) {
        var training = new InterviewTraining(topic, null, null, docs);
        var agent =
                new InterviewAgentPolicy()
                        .trainingPlan(
                                training,
                                new InterviewPlanningContext(
                                        "Java 后端", List.of(), List.of(), List.of(), ""),
                                mode == AiMode.MODEL ? "deepseek" : "mock",
                                List.of(),
                                null);
        if (Boolean.getBoolean("materialEval.adaptive")) {
            agent = new InterviewAgentPolicy().adaptivePlan(agent);
            assertThat(agent.version()).isEqualTo(InterviewAgentPolicy.ADAPTIVE_VERSION);
        }
        var session =
                new InterviewSession(
                                UUID.randomUUID().toString(),
                                "Java 后端",
                                null,
                                "",
                                InterviewState.WAITING_ANSWER,
                                1,
                                List.of(
                                        new InterviewSession.InterviewTurn(
                                                "interviewer",
                                                fixture.path("question").asString())))
                        .withAgent(agent);
        sessions.save(owner, session);
        return session;
    }

    private ObjectNode play(
            InterviewSession context, String branch, String arm, int round, String answer)
            throws Exception {
        var payload = new InterviewRun.Answer(UUID.randomUUID().toString(), round, answer);
        var input = objectMapper.createObjectNode();
        input.set("answer", objectMapper.valueToTree(payload));
        input.put("sessionHash", InterviewRunStore.sha(objectMapper.writeValueAsString(context)));
        String route = arm.equals("FIXED") ? "FIXED" : "TOOL";
        long start = System.nanoTime();
        String commandId =
                arm.equals("NATURAL")
                        ? acceptAnswer(context.sessionId(), payload.requestId(), round, answer)
                        : store.accept(
                                        owner,
                                        "ANSWER",
                                        payload.requestId(),
                                        InterviewRunStore.sha(input.toString()),
                                        context.sessionId(),
                                        round,
                                        () ->
                                                new InterviewRunStore.Fixed(
                                                        context.sessionId(),
                                                        input.toString(),
                                                        model.configuration(),
                                                        route))
                                .id();
        var run = store.get(owner, commandId);
        while (!run.terminal()) {
            var claim = store.claim(run);
            if (claim == null) Thread.sleep(100);
            else worker.execute(claim);
            if ((System.nanoTime() - start) / 1_000_000L > 95_000) break;
            run = store.get(owner, commandId);
        }
        run = store.get(owner, commandId);
        assertThat(run.route()).isEqualTo(route);
        var output =
                objectMapper
                        .createObjectNode()
                        .put("kind", "TURN")
                        .put("branch", branch)
                        .put("arm", arm)
                        .put("round", round)
                        .put("runId", run.id())
                        .put("sessionId", context.sessionId())
                        .put("answer", answer)
                        .put("question", context.turns().getLast().content())
                        .put("status", run.status())
                        .put("error", run.error())
                        .put("elapsedMs", (System.nanoTime() - start) / 1_000_000L)
                        .put("route", route)
                        .put("agentVersion", context.agent().version());
        if (run.checkpoint() != null) {
            var state = objectMapper.readTree(run.checkpoint());
            output.put("actionRepaired", state.path("actionRepaired").asBoolean())
                    .put("finalRepaired", state.path("repaired").asBoolean());
            if (state.has("approvedClaims"))
                output.put("approvedClaimCount", state.path("approvedClaims").size());
        }
        output.set(
                "usage",
                objectMapper.valueToTree(
                        jdbc.queryForList(
                                "SELECT attempt_id,status,error_code,usage_json,elapsed_ms FROM"
                                        + " interview_model_attempts WHERE run_id=? ORDER BY ordinal",
                                run.id())));
        if (!run.status().equals("SUCCEEDED")) {
            var repair = output.putArray("validationFailures");
            if (run.checkpoint() != null)
                for (var message : objectMapper.readTree(run.checkpoint()).path("messages"))
                    if ("user".equals(message.path("role").asString())
                            && message.path("content").asString().startsWith("服务端校验未通过"))
                        repair.add(message.path("content").asString());
            return output;
        }
        var saved = performGet("/api/interviews/sessions/" + context.sessionId(), token);
        var session =
                objectMapper
                        .readTree(saved.getResponse().getContentAsString(StandardCharsets.UTF_8))
                        .path("data");
        assertThat(saved.getResponse().getStatus()).isEqualTo(200);
        assertThat(session.path("state").asString()).isEqualTo("WAITING_ANSWER");
        assertThat(session.path("turnCount").asInt()).isEqualTo(round + 1);
        var turns = session.path("turns");
        assertThat(turns.path(turns.size() - 1).path("speaker").asString())
                .isEqualTo("interviewer");
        output.put("nextQuestion", turns.path(turns.size() - 1).path("content").asString());
        output.put("feedback", turns.path(turns.size() - 2).path("content").asString());
        output.set("evaluation", session.path("agent").path("evaluations").path(round - 1));
        return output;
    }

    private void append(JsonNode row) throws Exception {
        Files.writeString(results, row.toString() + "\n", StandardOpenOption.APPEND);
    }
}
