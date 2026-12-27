package cn.edu.whu.zhizhida.learning;

import cn.edu.whu.zhizhida.evaluation.api.AssessmentResult;
import cn.edu.whu.zhizhida.learning.api.LearningMemory.Observation;
import cn.edu.whu.zhizhida.learning.api.PracticeEvidenceSource.*;
import cn.edu.whu.zhizhida.learning.api.PracticeMemoryAccess.Pair;
import java.util.*;

/** 先覆盖不同能力和维度，再补充历史场次；单次训练的重复轮次不挤占跨场记忆。 */
final class PracticeMemoryRecall {
    private static final Comparator<Observation> RECENT =
            Comparator.comparing(Observation::createdAt)
                    .thenComparing(Observation::sourceRound)
                    .thenComparing(Observation::id)
                    .reversed();

    record Match(Observation gap, Observation retry, Pair pair) {}

    /** 只为最相关的一对保留两席，其余席位继续在最近观察中轮转。 */
    static List<Observation> select(List<Observation> recent, Match match, int limit) {
        if (match == null || limit < 2) return select(recent, limit);
        var result = new ArrayList<>(List.of(match.gap(), match.retry()));
        var rest =
                recent.stream()
                        .filter(r -> !sameSample(r, match.gap()) && !sameSample(r, match.retry()))
                        .toList();
        result.addAll(select(rest, limit - 2));
        return List.copyOf(result);
    }

    static boolean applicable(Context active, Snapshot source, Map<String, Snapshot> locked) {
        var context = source.context();
        if (!inScope(active, context)) return false;
        var link = context.retry();
        if (active.retry() != null)
            return active.retry().originalSessionId().equals(source.source().sessionId())
                    || active.retry().equals(link);
        if (link == null) return true;
        // 复练不会重复存储主题，不能把空主题当成任意项目/主题的通配符。
        var parent = locked.get(link.originalSessionId());
        return parent != null
                && parent.context() != null
                && active.topic().equals(parent.context().topic())
                && active.materialsHash().equals(parent.context().materialsHash())
                && link.roundHash()
                        .equals(parent.context().roundHashes().get(link.originalRound()));
    }

    private static boolean inScope(Context active, Context source) {
        return source != null
                && active.materialsHash().equals(source.materialsHash())
                && (active.retry() != null
                        || source.retry() != null
                        || active.topic().equals(source.topic()));
    }

    private static boolean sameSample(Observation a, Observation b) {
        return a.sourceSessionId().equals(b.sourceSessionId()) && sameDimension(a, b);
    }

    private static boolean sameDimension(Observation a, Observation b) {
        return a.competencyId().equals(b.competencyId())
                && a.dimension().equals(b.dimension())
                && a.rubricVersion().equals(b.rubricVersion())
                && a.executionMode().equals(b.executionMode());
    }

    static Match best(List<Observation> qualified, Map<String, Snapshot> sources, Context active) {
        var bySession = new HashMap<String, List<Observation>>();
        for (var row : qualified)
            bySession.computeIfAbsent(row.sourceSessionId(), key -> new ArrayList<>()).add(row);
        var matches = new ArrayList<Match>();
        for (var retry : qualified) {
            var link = sources.get(retry.sourceSessionId()).context().retry();
            if (link == null) continue;
            for (var gap : bySession.getOrDefault(link.originalSessionId(), List.of())) {
                if (gap.sourceRound() != link.originalRound() || !sameDimension(gap, retry))
                    continue;
                var pair = pair(gap, retry, sources, active);
                if (pair != null) matches.add(new Match(gap, retry, pair));
            }
        }
        return matches.stream()
                .min(
                        Comparator.comparing((Match m) -> m.pair().target().equals("RETRY_ROUND"))
                                .thenComparing(Match::retry, RECENT)
                                .thenComparing(Match::gap, RECENT))
                .orElse(null);
    }

    /** 维度只用于对齐量表。必须另有服务端复练关系、原轮问答和本次回答引文。 */
    static Pair pair(
            Observation gap, Observation retry, Map<String, Snapshot> sources, Context active) {
        if (gap == null
                || retry == null
                || gap.sourceSessionId().equals(retry.sourceSessionId())
                || !sameDimension(gap, retry)) return null;
        var original = sources.get(gap.sourceSessionId());
        var repeated = sources.get(retry.sourceSessionId());
        var before = original.context();
        var after = repeated.context();
        if (before == null || after == null || after.retry() == null || !inScope(before, after))
            return null;
        var link = after.retry();
        if (!gap.sourceSessionId().equals(link.originalSessionId())
                || gap.sourceRound() != link.originalRound()
                || !gap.competencyId().equals(link.competencyId())
                || !link.roundHash().equals(before.roundHashes().get(gap.sourceRound()))
                || !original.facts().contains(gap.fact())
                || !repeated.facts().contains(retry.fact())) return null;
        if (active != null
                && (!inScope(active, before)
                        || !inScope(active, after)
                        || active.retry() != null && !active.retry().equals(link))) return null;
        var fact = retry.fact();
        if (fact.observation() != AssessmentResult.Observation.OBSERVED
                || fact.claim().status() == AssessmentResult.ClaimStatus.INSUFFICIENT
                || fact.evidence().stream()
                        .noneMatch(
                                e ->
                                        e.ownerId() == repeated.source().owner()
                                                && e.validity() == AssessmentResult.Validity.VALID
                                                && "ANSWER_SELF_REPORT".equals(e.sourceType())
                                                && (retry.sourceSessionId()
                                                                + ":answer:"
                                                                + retry.sourceRound())
                                                        .equals(e.sourceId())
                                                && e.sourceVersion()
                                                        .equals(
                                                                after.answerHashes()
                                                                        .get(retry.sourceRound()))
                                                && !e.quote().isBlank())) return null;
        boolean disputed = fact.claim().status() != AssessmentResult.ClaimStatus.SUPPORTED;
        var targets =
                before.targets().stream().filter(t -> t.round() == gap.sourceRound()).toList();
        var later = after.targets().stream().filter(t -> t.round() == retry.sourceRound()).toList();
        var selected =
                active == null
                        ? Optional.<Target>empty()
                        : active.targets().stream()
                                .filter(Target::currentCompetency)
                                .max(Comparator.comparingInt(Target::round));
        if (targets.isEmpty() && later.isEmpty()) {
            if (selected.isPresent()
                    || gap.fact().observation() == AssessmentResult.Observation.NOT_APPLICABLE
                    || gap.fact().claim().status() == AssessmentResult.ClaimStatus.SUPPORTED)
                return null;
            return new Pair(
                    gap.id(), retry.id(), "RETRY_ROUND", disputed ? "DISPUTED" : "NEW_SELF_REPORT");
        }
        // 有事实目标时禁止降级成泛化维度匹配，也不能把范围变化误读为改口。
        for (var old : targets) {
            if (selected.isPresent() && !sameTarget(old, selected.get())) continue;
            for (var next : later) {
                if (!sameTarget(old, next)
                        || next.status().equals("OPEN")
                        || next.quote() == null
                        || next.quote().isBlank()
                        || fact.evidence().stream()
                                .noneMatch(
                                        e ->
                                                "ANSWER_SELF_REPORT".equals(e.sourceType())
                                                        && e.quote().contains(next.quote())))
                    continue;
                boolean conflict =
                        disputed
                                || next.status().equals("DISPUTED")
                                || old.status().equals("CLARIFIED")
                                        && !old.valueHash().equals(next.valueHash());
                if (old.status().equals("CLARIFIED") && !conflict) continue;
                return new Pair(
                        gap.id(),
                        retry.id(),
                        old.type(),
                        conflict ? "DISPUTED" : "CLARIFICATION_CANDIDATE");
            }
        }
        return null;
    }

    private static boolean sameTarget(Target a, Target b) {
        return a.type().equals(b.type())
                && a.subjectHash() != null
                && a.subjectHash().equals(b.subjectHash());
    }

    static List<Observation> select(List<Observation> observations, int limit) {
        var competencies = new TreeMap<String, Map<String, List<Observation>>>();
        var seen = new HashSet<List<String>>();
        observations.stream()
                .sorted(RECENT)
                .forEach(
                        row -> {
                            var key =
                                    List.of(
                                            row.competencyId(),
                                            row.dimension(),
                                            row.rubricVersion(),
                                            row.sourceSessionId());
                            if (seen.add(key))
                                competencies
                                        .computeIfAbsent(
                                                row.competencyId(), ignored -> new TreeMap<>())
                                        .computeIfAbsent(
                                                row.dimension() + "/" + row.rubricVersion(),
                                                ignored -> new ArrayList<>())
                                        .add(row);
                        });
        var queues = new ArrayList<List<Observation>>();
        for (var dimensions : competencies.values()) {
            var groups = new ArrayList<>(dimensions.values());
            groups.sort((left, right) -> RECENT.compare(left.getFirst(), right.getFirst()));
            queues.add(interleave(groups, Integer.MAX_VALUE));
        }
        return interleave(queues, limit);
    }

    private static List<Observation> interleave(
            List<? extends List<Observation>> groups, int limit) {
        var selected = new ArrayList<Observation>();
        for (int depth = 0; selected.size() < limit; depth++) {
            boolean added = false;
            for (var group : groups) {
                if (depth < group.size()) {
                    selected.add(group.get(depth));
                    added = true;
                    if (selected.size() == limit) return List.copyOf(selected);
                }
            }
            if (!added) break;
        }
        return List.copyOf(selected);
    }
}
