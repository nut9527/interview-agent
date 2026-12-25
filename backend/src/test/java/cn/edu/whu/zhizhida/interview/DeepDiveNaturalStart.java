package cn.edu.whu.zhizhida.interview;

import static org.assertj.core.api.Assertions.assertThat;

import cn.edu.whu.zhizhida.ai.api.AiMode;
import cn.edu.whu.zhizhida.interview.api.InterviewExperience;
import cn.edu.whu.zhizhida.interview.api.InterviewMaterialAnalysisAccess.Finding;
import cn.edu.whu.zhizhida.interview.api.InterviewSession;
import cn.edu.whu.zhizhida.interview.api.InterviewState;
import cn.edu.whu.zhizhida.interview.api.InterviewTraining;
import cn.edu.whu.zhizhida.interview.api.KnowledgeSnapshot;
import cn.edu.whu.zhizhida.interview.domain.InterviewAgentPolicy;
import java.util.List;
import java.util.Map;
import tools.jackson.databind.ObjectMapper;
import tools.jackson.databind.node.ObjectNode;

/** Exercises the public START command without seeding an opening or its topic-specific facts. */
final class DeepDiveNaturalStart {
    private DeepDiveNaturalStart() {}

    record Opening(InterviewSession session, ObjectNode output) {}

    private record Document(String id, int version, String sha256) {}

    private static List<Document> versions(List<KnowledgeSnapshot> docs) {
        return docs.stream().map(d -> new Document(d.id(), d.version(), d.sha256())).toList();
    }

    static Opening open(
            MaterialAgentEvaluationIT test,
            ObjectMapper json,
            List<KnowledgeSnapshot> docs,
            boolean analysisReady)
            throws Exception {
        assertThat(docs).hasSize(2);
        assertThat(test.model.followUpGoalsEnabled()).isFalse();
        var output =
                json.createObjectNode()
                        .put("kind", "NATURAL_START")
                        .put("round", 0)
                        .put("analysisReady", analysisReady)
                        .put("matchingFindings", 0)
                        .put("materialTriggered", false)
                        .put("elapsedMs", 0)
                        .putNull("question")
                        .putNull("agentVersion")
                        .putNull("route");
        output.putArray("usage");
        output.set("documents", json.valueToTree(versions(docs)));
        if (!analysisReady && test.mode == AiMode.MODEL) {
            output.put("status", "NOT_RUN").put("error", "ANALYSIS_NOT_READY");
            return new Opening(null, output);
        }

        long start = System.nanoTime();
        String id =
                test.acceptStart(
                        Map.of(
                                "targetRole", "Java 后端",
                                "totalRounds", 6,
                                "experienceMode", "TEACHING",
                                "trainingTopic", "CONCURRENCY",
                                "knowledgeDocumentIds",
                                        docs.stream().map(KnowledgeSnapshot::id).toList()));
        var run = test.store.get(test.owner, id);
        assertThat(run.operation()).isEqualTo("START");
        assertThat(run.route()).isEqualTo("TOOL");
        String version = json.readTree(run.input()).at("/session/agent/version").asString();
        assertThat(version).isEqualTo(InterviewAgentPolicy.ADAPTIVE_VERSION);
        while (!run.terminal() && (System.nanoTime() - start) / 1_000_000L < 95_000) {
            var claim = test.store.claim(run);
            if (claim == null) Thread.sleep(100);
            else test.worker.execute(claim);
            run = test.store.get(test.owner, id);
        }
        output.put("elapsedMs", (System.nanoTime() - start) / 1_000_000L)
                .put("runId", id)
                .put("sessionId", run.sessionId())
                .put("route", run.route())
                .put("agentVersion", version)
                .put("status", run.status())
                .put("error", run.terminal() ? run.error() : "HARNESS_TIMEOUT");
        var usage =
                test.jdbc.queryForList(
                        "SELECT attempt_id,status,error_code,usage_json,elapsed_ms FROM"
                                + " interview_model_attempts WHERE run_id=? ORDER BY ordinal",
                        id);
        output.set("usage", json.valueToTree(usage));
        // Only answer commands receive the material handoff. A ready analysis is not a trigger.
        if (run.checkpoint() != null)
            assertThat(json.readTree(run.checkpoint()).has("materialAnalysis")).isFalse();
        if (!"SUCCEEDED".equals(run.status())) return new Opening(null, output);

        var session = test.sessions.findById(test.owner, run.sessionId()).orElseThrow();
        assertThat(session.state()).isEqualTo(InterviewState.WAITING_ANSWER);
        assertThat(session.turnCount()).isOne();
        assertThat(session.totalRounds()).isEqualTo(6);
        assertThat(session.experience().format()).isEqualTo(InterviewExperience.Format.TEACHING);
        assertThat(session.agent().version()).isEqualTo(version);
        var training = session.agent().training();
        assertThat(training.topic()).isEqualTo(InterviewTraining.Topic.CONCURRENCY);
        assertThat(training.question()).isNull();
        assertThat(versions(training.knowledge()))
                .containsExactlyInAnyOrderElementsOf(versions(docs));
        if (test.mode == AiMode.MODEL) assertThat(usage).isNotEmpty();
        var opening = session.turns().getLast();
        assertThat(opening.speaker()).isEqualTo("interviewer");
        assertThat(opening.content()).isNotBlank();
        output.put("question", opening.content())
                .put(
                        "matchingFindings",
                        test.material.find(test.owner, training.knowledge()).size());
        return new Opening(session, output);
    }

    /** Record the actual handoff even if a later validation step prevented the turn committing. */
    static void recordHandoff(
            MaterialAgentEvaluationIT test,
            ObjectMapper json,
            ObjectNode turn,
            List<KnowledgeSnapshot> docs) {
        if (!turn.hasNonNull("runId")) return;
        var run = test.store.get(test.owner, turn.path("runId").asString());
        assertThat(run.operation()).isEqualTo("ANSWER");
        var checkpoint =
                run.checkpoint() == null
                        ? json.createObjectNode()
                        : json.readTree(run.checkpoint());
        assertThat(checkpoint.has("followUpGoals")).isFalse();
        var selected = checkpoint.at("/materialAnalysis/finding");
        var review = turn.at("/evaluation/materialReview");
        turn.put("materialTriggered", selected.isObject())
                .put("materialFindingId", selected.path("id").asString(null))
                .put("materialDisposition", review.path("status").asString(null));
        if (selected.isObject())
            assertThat(test.material.find(test.owner, docs))
                    .contains(json.treeToValue(selected, Finding.class));
        if ("SUCCEEDED".equals(run.status())) {
            assertThat(review.isObject()).isEqualTo(selected.isObject());
            if (review.isObject()) assertThat(review.path("finding")).isEqualTo(selected);
        } else {
            assertThat(review.isObject()).isFalse();
        }
    }
}
