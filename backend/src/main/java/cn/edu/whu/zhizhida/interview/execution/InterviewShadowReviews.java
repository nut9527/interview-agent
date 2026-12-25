package cn.edu.whu.zhizhida.interview.execution;

import static cn.edu.whu.zhizhida.interview.EvidenceReviewModel.POLICY;

import cn.edu.whu.zhizhida.common.*;
import cn.edu.whu.zhizhida.interview.EvidenceReviewModel;
import cn.edu.whu.zhizhida.interview.InterviewSessionRepository;
import cn.edu.whu.zhizhida.interview.InterviewSourceGuard;
import cn.edu.whu.zhizhida.interview.api.*;
import cn.edu.whu.zhizhida.learning.api.PracticeMemoryAccess;
import cn.edu.whu.zhizhida.quota.AiRequestQuota;
import java.util.*;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.support.TransactionTemplate;
import tools.jackson.databind.DeserializationFeature;
import tools.jackson.databind.ObjectMapper;

/** 业务事务只登记候选指纹。只有重新获得来源资格并预占全局额度后才可发出独立请求。 */
@Service
public class InterviewShadowReviews {
    private final JdbcTemplate jdbc;
    private final TransactionTemplate tx;
    private final ObjectMapper json;
    private final InterviewSessionRepository sessions;
    private final InterviewSourceGuard guard;
    private final PracticeMemoryAccess memory;
    private final EvidenceReviewModel model;
    private final AiRequestQuota quota;
    private final boolean enabled;
    private final int controlPercent;

    public InterviewShadowReviews(
            JdbcTemplate jdbc,
            TransactionTemplate tx,
            ObjectMapper json,
            InterviewSessionRepository sessions,
            InterviewSourceGuard guard,
            PracticeMemoryAccess memory,
            EvidenceReviewModel model,
            AiRequestQuota quota,
            @Value("${interview.shadow-review.enabled:false}") boolean enabled,
            @Value("${interview.shadow-review.control-percent:10}") int controlPercent) {
        this.jdbc = jdbc;
        this.tx = tx;
        this.json = json;
        this.sessions = sessions;
        this.guard = guard;
        this.memory = memory;
        this.model = model;
        this.quota = quota;
        this.enabled = enabled && model.available();
        if (controlPercent < 0 || controlPercent > 100)
            throw new IllegalArgumentException("Invalid shadow review sampling");
        this.controlPercent = controlPercent;
    }

    void register(InterviewRunStore.Row row, InterviewSession session) {
        if (!enabled || !"ANSWER".equals(row.operation())) return;
        var selection =
                ShadowReviewCandidate.select(
                        row.owner(),
                        session,
                        row.expectedTurn(),
                        Math.floorMod(row.id().hashCode(), 100) < controlPercent);
        if (selection == null) return;
        jdbc.update(
                """
INSERT INTO interview_shadow_reviews(run_id,session_id,owner_id,round_no,candidate_hash,policy_version,model_name,model_hash,trigger_kind)
VALUES(?,?,?,?,?,?,?,?,?)
""",
                row.id(),
                row.sessionId(),
                row.owner(),
                row.expectedTurn(),
                hash(selection),
                POLICY,
                model.modelName(),
                model.configurationHash(),
                selection.trigger());
    }

    private record Job(
            String run,
            long owner,
            String session,
            int round,
            String hash,
            String policy,
            String model,
            String config,
            String trigger,
            String status,
            String failure,
            String usage,
            Long tokens,
            Long elapsed,
            String verdict,
            String input) {}

    private List<Job> jobs(String filter, Object... parameters) {
        return jdbc.query(
                """
SELECT s.*, r.input_json FROM interview_shadow_reviews s JOIN interview_runs r ON r.id=s.run_id WHERE
"""
                        + filter,
                (r, n) ->
                        new Job(
                                r.getString("run_id"),
                                r.getLong("owner_id"),
                                r.getString("session_id"),
                                r.getInt("round_no"),
                                r.getString("candidate_hash"),
                                r.getString("policy_version"),
                                r.getString("model_name"),
                                r.getString("model_hash"),
                                r.getString("trigger_kind"),
                                r.getString("status"),
                                r.getString("failure_code"),
                                r.getString("usage_status"),
                                r.getObject("total_tokens", Long.class),
                                r.getObject("elapsed_ms", Long.class),
                                r.getString("verdict_json"),
                                r.getString("input_json")),
                parameters);
    }

    private String hash(ShadowReviewCandidate.Selection selection) {
        return JsonFingerprint.sha(json.valueToTree(selection));
    }

    private ShadowReviewCandidate authorized(Job job, InterviewSession session, boolean lock) {
        if (lock) guard.lock(job.owner(), session);
        else guard.require(job.owner(), session);
        var selection = json.readTree(job.input()).path("practiceMemory");
        if (selection.isObject()) {
            var fixed = json.treeToValue(selection, PracticeMemoryAccess.Selection.class);
            if (fixed.available()) {
                if (lock) memory.lockForCommit(job.owner(), fixed);
                else memory.read(job.owner(), fixed);
            }
        }
        var candidate =
                ShadowReviewCandidate.select(
                        job.owner(), session, job.round(), "CONTROL".equals(job.trigger()));
        if (candidate == null || !hash(candidate).equals(job.hash()))
            throw new SourceRevokedException();
        return candidate.candidate();
    }

    public List<ShadowReview> forSession(long owner, String sessionId) {
        var session =
                sessions.findById(owner, sessionId)
                        .orElseThrow(() -> new ResourceNotFoundException("面试不存在"));
        if (session.experience() != null
                && session.experience().format() == InterviewExperience.Format.FORMAL
                && session.state() != InterviewState.FINISHED) return List.of();
        var views = new ArrayList<ShadowReview>();
        for (var job :
                jobs("s.owner_id=? AND s.session_id=? ORDER BY s.round_no", owner, sessionId)) {
            try {
                var candidate = authorized(job, session, false);
                var evidence =
                        candidate.sources().stream()
                                .map(e -> new ShadowReview.Quote(e.sourceId(), e.quote()))
                                .toList();
                var verdict =
                        job.verdict() == null
                                ? null
                                : json.readValue(job.verdict(), ShadowReview.Verdict.class);
                views.add(
                        new ShadowReview(
                                job.run(),
                                job.status(),
                                job.round(),
                                job.trigger(),
                                job.model(),
                                job.policy(),
                                candidate.claim(),
                                submittedFeedback(session, job.round()),
                                evidence,
                                verdict,
                                job.failure(),
                                job.usage(),
                                job.tokens(),
                                job.elapsed()));
            } catch (SourceRevokedException | MemoryRevokedException revoked) {
                // 当前授权已撤销，避免展示可反推原材料的主张、引文与模型理由。
                views.add(
                        new ShadowReview(
                                job.run(),
                                "UNREVIEWED",
                                job.round(),
                                job.trigger(),
                                job.model(),
                                job.policy(),
                                null,
                                null,
                                List.of(),
                                null,
                                "SOURCE_REVOKED",
                                job.usage(),
                                job.tokens(),
                                job.elapsed()));
            }
        }
        return List.copyOf(views);
    }

    private static String submittedFeedback(InterviewSession session, int round) {
        var turns = session.turns();
        int answered = 0;
        for (int index = 0; index + 1 < turns.size(); index++) {
            if ("user".equals(turns.get(index).speaker()) && ++answered == round) {
                var next = turns.get(index + 1);
                return "system".equals(next.speaker()) && next.content().startsWith("即时反馈：")
                        ? next.content().substring("即时反馈：".length())
                        : null;
            }
        }
        return null;
    }

    /** 只可从 PENDING 进入 SENDING。中断的发送标为未知，不交给另一个进程重新推理。 */
    public void processNext() {
        if (!enabled) return;
        jdbc.update(
                """
UPDATE interview_shadow_reviews SET status='UNREVIEWED',failure_code='SEND_UNCONFIRMED'
WHERE status='SENDING' AND started_at < TIMESTAMPADD(SECOND,-90,CURRENT_TIMESTAMP(6))
""");
        var pending = jobs("s.status='PENDING' ORDER BY s.queued_at,s.run_id LIMIT 1");
        if (pending.isEmpty()) return;
        var job = pending.getFirst();
        ShadowReviewCandidate candidate;
        try {
            candidate =
                    tx.execute(
                            s -> {
                                var session =
                                        sessions.findByIdForUpdate(job.owner(), job.session())
                                                .orElseThrow(SourceRevokedException::new);
                                var fixed = authorized(job, session, true);
                                if (!POLICY.equals(job.policy())
                                        || !model.configurationHash().equals(job.config())) {
                                    failPending(job, "CONFIG_CHANGED");
                                    return null;
                                }
                                int changed =
                                        jdbc.update(
                                                """
UPDATE interview_shadow_reviews SET status='SENDING',usage_status='UNKNOWN',started_at=CURRENT_TIMESTAMP(6)
WHERE run_id=? AND status='PENDING'
""",
                                                job.run());
                                if (changed == 0) return null;
                                quota.reserveRunAttempt();
                                return fixed;
                            });
        } catch (SourceRevokedException | MemoryRevokedException revoked) {
            failPending(job, "SOURCE_REVOKED");
            return;
        } catch (BusinessException unavailable) {
            failPending(job, "ADMISSION_DENIED");
            return;
        }
        if (candidate == null) return;
        ShadowReview.Verdict verdict = null;
        EvidenceReviewModel.Reply response = null;
        String failure = null;
        try {
            response = model.review(job.run(), json.writeValueAsString(candidate));
            if (!response.complete()) throw new IllegalArgumentException("Incomplete review");
            verdict =
                    candidate.validate(
                            json.reader()
                                    .with(DeserializationFeature.FAIL_ON_TRAILING_TOKENS)
                                    .readTree(response.content()));
        } catch (RuntimeException ex) {
            failure = response == null ? "CALL_UNCONFIRMED" : "INVALID_VERDICT";
        }
        try {
            settle(job, verdict, failure, response);
        } catch (SourceRevokedException | MemoryRevokedException revoked) {
            writeResult(job, null, "SOURCE_REVOKED", response);
        }
    }

    private void failPending(Job job, String code) {
        jdbc.update(
                "UPDATE interview_shadow_reviews SET status='UNREVIEWED', failure_code=? WHERE"
                        + " run_id=? AND status='PENDING'",
                code,
                job.run());
    }

    private void settle(
            Job job,
            ShadowReview.Verdict verdict,
            String failure,
            EvidenceReviewModel.Reply response) {
        tx.executeWithoutResult(
                s -> {
                    var session = sessions.findByIdForUpdate(job.owner(), job.session());
                    if (session.isEmpty()) return;
                    // A fresh transaction rechecks permissions after the network call.
                    authorized(job, session.get(), true);
                    writeResult(job, verdict, failure, response);
                });
    }

    private void writeResult(
            Job job,
            ShadowReview.Verdict verdict,
            String failure,
            EvidenceReviewModel.Reply response) {
        jdbc.update(
                """
UPDATE interview_shadow_reviews SET status=?,failure_code=?,verdict_json=?,usage_status=?,total_tokens=?,
    elapsed_ms=TIMESTAMPDIFF(MICROSECOND,started_at,CURRENT_TIMESTAMP(6)) DIV 1000
WHERE run_id=? AND status='SENDING'
""",
                verdict == null ? "UNREVIEWED" : "REVIEWED",
                failure,
                verdict == null ? null : json.writeValueAsString(verdict),
                response == null ? "UNKNOWN" : response.usageStatus(),
                response == null ? null : response.totalTokens(),
                job.run());
    }
}
