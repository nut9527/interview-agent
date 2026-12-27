package cn.edu.whu.zhizhida.interview;

import cn.edu.whu.zhizhida.common.Sha256;
import cn.edu.whu.zhizhida.common.persistence.JsonColumnCodec;
import cn.edu.whu.zhizhida.evaluation.api.AssessmentResult;
import cn.edu.whu.zhizhida.interview.api.InterviewSession;
import cn.edu.whu.zhizhida.interview.api.InterviewState;
import cn.edu.whu.zhizhida.learning.api.LearningMemory;
import cn.edu.whu.zhizhida.learning.api.PracticeEvidenceSource;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Optional;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Repository;
import org.springframework.transaction.annotation.Propagation;
import org.springframework.transaction.annotation.Transactional;

/** 将已完成面试中的事实转换为学习模块约定的证据结构。 */
@Repository
public class InterviewPracticeEvidenceSource implements PracticeEvidenceSource {
    private final InterviewSessionRepository sessions;
    private final InterviewSourceGuard guard;
    private final JdbcTemplate jdbc;
    private final JsonColumnCodec json;

    public InterviewPracticeEvidenceSource(
            InterviewSessionRepository sessions,
            InterviewSourceGuard guard,
            JdbcTemplate jdbc,
            JsonColumnCodec json) {
        this.sessions = sessions;
        this.guard = guard;
        this.jdbc = jdbc;
        this.json = json;
    }

    @Override
    @Transactional(propagation = Propagation.MANDATORY)
    public Optional<Snapshot> lock(long owner, String id) {
        return snapshot(owner, id, false);
    }

    @Override
    @Transactional(propagation = Propagation.MANDATORY)
    public Optional<Snapshot> lockForPair(long owner, String id) {
        return snapshot(owner, id, true);
    }

    private Optional<Snapshot> snapshot(long owner, String id, boolean withContext) {
        var session = sessions.findByIdForUpdate(owner, id);
        if (session.isEmpty()
                || session.get().state() != InterviewState.FINISHED
                || session.get().agent() == null) return Optional.empty();
        var s = session.get();
        if (!guard.usable(owner, s.agent())) return Optional.empty();
        guard.lock(owner, s);
        var facts = new ArrayList<LearningMemory.Fact>();
        for (var evaluation : s.agent().evaluations()) {
            var a = evaluation.assessment();
            if (a == null) continue; // 旧版等级不能被转换为并不存在的评分维度观察。
            if (a.detail() != null) {
                var d = a.detail();
                for (var item : d.items())
                    facts.add(
                            fact(
                                    owner,
                                    evaluation.round(),
                                    evaluation.competencyId(),
                                    item.dimension().name(),
                                    d.rubric().version(),
                                    a.executionMode(),
                                    item.status(),
                                    item.claim(),
                                    d.evidence()));
            } else
                for (var item : a.items())
                    facts.add(
                            fact(
                                    owner,
                                    evaluation.round(),
                                    evaluation.competencyId(),
                                    item.dimension().name(),
                                    a.rubric().version(),
                                    a.executionMode(),
                                    item.status(),
                                    item.claim(),
                                    a.evidence()));
        }
        return Optional.of(
                new Snapshot(
                        new SourceRef(owner, id, version(json.write(s.agent()))),
                        facts,
                        withContext ? context(s) : null));
    }

    @Override
    public List<RetryHint> retryHints(
            long owner,
            List<String> competencies,
            String mode,
            Instant since,
            String excludedSession) {
        var args =
                new ArrayList<Object>(
                        List.of(owner, excludedSession, java.sql.Timestamp.from(since), mode));
        args.addAll(competencies);
        return jdbc.query(
                """
                SELECT session_id, JSON_UNQUOTE(JSON_EXTRACT(agent_json,'$.training.retry.sourceSessionId')),
                       JSON_EXTRACT(agent_json,'$.training.retry.sourceRound')
                FROM interview_sessions
                WHERE user_id=? AND state='FINISHED' AND session_id<>? AND updated_at>=?
                  AND JSON_UNQUOTE(JSON_EXTRACT(agent_json,'$.executionMode'))=?
                  AND JSON_UNQUOTE(JSON_EXTRACT(agent_json,'$.training.retry.competencyId')) IN (%s)
                ORDER BY updated_at DESC,session_id DESC LIMIT 12
                """
                        .formatted(String.join(",", Collections.nCopies(competencies.size(), "?"))),
                (r, n) -> new RetryHint(r.getString(1), r.getString(2), r.getInt(3)),
                args.toArray());
    }

    /** 材料和完整问答只传指纹，目标引文供内存中核对，不写入命令。复练会沿用原材料。 */
    public static Context context(InterviewSession session) {
        var training = session.agent().training();
        var retry = training == null ? null : training.retry();
        var question = training == null ? null : training.question();
        var documents =
                training == null || training.knowledge() == null
                        ? List.of()
                        : training.knowledge().stream()
                                .map(k -> fingerprint(k.id(), k.version(), k.sha256()))
                                .sorted()
                                .toList();
        String materials =
                fingerprint(
                        session.mode(),
                        session.targetRole(),
                        session.resumeId(),
                        session.resumeRevision(),
                        session.resumeSnapshot(),
                        session.jobSnapshot(),
                        documents,
                        question == null ? null : fingerprint(question.id(), question.version()));
        var rounds = new HashMap<Integer, String>();
        var answers = new HashMap<Integer, String>();
        var answerTexts = new ArrayList<String>();
        String prompt = "";
        for (var turn : session.turns()) {
            if ("interviewer".equals(turn.speaker())) prompt = turn.content();
            if ("user".equals(turn.speaker())) {
                int round = rounds.size() + 1;
                rounds.put(round, fingerprint(prompt, turn.content()));
                answers.put(round, Sha256.hex(turn.content()));
                answerTexts.add(turn.content());
            }
        }
        var targets = new ArrayList<Target>();
        for (var evaluation : session.agent().evaluations()) {
            var goals = evaluation.followUpGoals();
            if (goals == null) continue;
            for (var goal : goals.goals()) {
                if (goal.id() == null || !goal.id().startsWith("FACT_")) continue;
                var scope = InterviewFactPlanning.scope(goal);
                int round = evaluation.round();
                String answer =
                        round > 0 && round <= answerTexts.size() ? answerTexts.get(round - 1) : "";
                int start =
                        goal.quote() == null || goal.quote().isBlank()
                                ? -1
                                : answer.indexOf(goal.quote());
                boolean bound =
                        goal.answerRound() != null
                                && goal.answerRound() == round
                                && start >= 0
                                && answer.indexOf(goal.quote(), start + 1) < 0;
                targets.add(
                        new Target(
                                evaluation.round(),
                                goal.id(),
                                scope == null || !bound ? null : fingerprint(goal.label(), scope),
                                fingerprint(goal.condition()),
                                goal.status().name(),
                                goal.quote(),
                                evaluation
                                        .competencyId()
                                        .equals(session.agent().activeCompetencyId())));
            }
        }
        return new Context(
                materials,
                training == null || training.topic() == null ? "" : training.topic().name(),
                retry == null
                        ? null
                        : new Retry(
                                retry.sourceSessionId(),
                                retry.sourceRound(),
                                retry.competencyId(),
                                fingerprint(retry.question(), retry.answer())),
                rounds,
                answers,
                targets);
    }

    private static String fingerprint(Object... values) {
        var text = new StringBuilder();
        for (var value : values)
            text.append(value == null ? -1 : value.toString().length()).append(':').append(value);
        return Sha256.hex(text.toString());
    }

    private LearningMemory.Fact fact(
            long owner,
            int round,
            String competency,
            String dimension,
            String rubric,
            String mode,
            AssessmentResult.Observation status,
            AssessmentResult.Claim claim,
            List<AssessmentResult.Evidence> evidence) {
        var selected =
                evidence.stream()
                        .filter(e -> claim.evidenceIds().contains(e.evidenceId()))
                        .toList();
        if (selected.stream()
                        .anyMatch(
                                e ->
                                        e.ownerId() != owner
                                                || e.validity() != AssessmentResult.Validity.VALID)
                || selected.size() != new HashSet<>(claim.evidenceIds()).size())
            throw new IllegalStateException("Invalid learning evidence");
        return new LearningMemory.Fact(
                round, competency, dimension, rubric, mode, status, claim, selected);
    }

    @Override
    public List<SourceRef> scan(String after, int limit) {
        return jdbc.query(
                "SELECT user_id,session_id,SHA2(agent_json,256) AS version FROM interview_sessions "
                        + "WHERE session_id>? AND state='FINISHED' AND agent_json IS NOT NULL ORDER BY session_id LIMIT ?",
                (r, n) -> new SourceRef(r.getLong(1), r.getString(2), r.getString(3)),
                after,
                limit);
    }

    public static String version(String text) {
        return Sha256.hex(text);
    }
}
