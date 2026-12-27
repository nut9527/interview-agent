package cn.edu.whu.zhizhida.learning;

import cn.edu.whu.zhizhida.common.MemoryRevokedException;
import cn.edu.whu.zhizhida.learning.api.*;
import cn.edu.whu.zhizhida.learning.api.LearningMemory.Observation;
import cn.edu.whu.zhizhida.learning.api.PracticeEvidenceSource.*;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.*;
import java.util.function.Supplier;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.*;

/** 只读取数量受限、执行模式相同且评价标准兼容的历史观察；用户更正不作为模型指令。 */
@Service
public class LearningPracticeMemory implements PracticeMemoryAccess {
    public static final int MAX_REFERENCES = 20;
    private static final Set<String> RUBRICS = Set.of("qualitative-v1", "behavioral-six-v1");
    private final LearningMemoryStore store;
    private final PracticeEvidenceSource sources;
    private final boolean enabled, paired;

    public LearningPracticeMemory(
            LearningMemoryStore store,
            PracticeEvidenceSource sources,
            @Value("${learning.practice-tools-enabled:false}") boolean enabled,
            @Value("${learning.paired-practice-enabled:false}") boolean paired) {
        this.store = store;
        this.sources = sources;
        this.enabled = enabled;
        this.paired = paired;
    }

    @Override
    @Transactional
    public Selection freeze(
            long owner, List<String> competencies, String mode, String excludedSession) {
        return freeze(owner, competencies, mode, excludedSession, null);
    }

    @Override
    @Transactional
    public Selection freeze(
            long owner,
            List<String> competencies,
            String mode,
            String excludedSession,
            Supplier<Context> context) {
        if (!enabled || !store.personalizationEnabled(owner)) return Selection.none();
        Instant since = Instant.now().minus(180, ChronoUnit.DAYS);
        var scope = competencies.stream().distinct().sorted().toList();
        if (scope.isEmpty() || scope.size() > 12) return Selection.none();
        var candidates = store.practiceCandidates(owner, scope, mode, since, excludedSession);
        var candidateIds = new HashSet<String>();
        var sourceIds = new TreeSet<String>();
        candidates.forEach(
                row -> {
                    candidateIds.add(row.id());
                    sourceIds.add(row.sourceSessionId());
                });
        var recentIds = Set.copyOf(candidateIds);
        var active = paired && context != null ? context.get() : null;
        boolean usePairs = active != null;
        if (usePairs) {
            var hints =
                    sources.retryHints(owner, scope, mode, since, excludedSession).stream()
                            .filter(h -> !excludedSession.equals(h.originalSessionId()))
                            .toList();
            for (var hint : hints) {
                sourceIds.add(hint.originalSessionId());
                sourceIds.add(hint.sessionId());
            }
            candidateIds.addAll(store.retryCandidates(owner, hints, mode, since, excludedSession));
        }
        var locked = lockSources(owner, sourceIds, usePairs);
        var prefs = store.preferences(owner);
        if (!prefs.personalizationEnabled()) return Selection.none();
        locked.forEach(
                (id, s) ->
                        store.withdrawChanged(owner, id, s == null ? null : s.source().version()));
        var qualified = new ArrayList<Observation>();
        for (var row : store.current(owner, List.copyOf(candidateIds))) {
            var source = locked.get(row.sourceSessionId());
            if (source != null
                    && eligible(row, scope, mode, since)
                    && row.sourceVersion().equals(source.source().version())
                    && (!usePairs || PracticeMemoryRecall.applicable(active, source, locked)))
                qualified.add(row);
        }
        var match = usePairs ? PracticeMemoryRecall.best(qualified, locked, active) : null;
        var recent = qualified.stream().filter(r -> recentIds.contains(r.id())).toList();
        var refs =
                PracticeMemoryRecall.select(recent, match, MAX_REFERENCES).stream()
                        .map(
                                row ->
                                        new Reference(
                                                row.id(),
                                                row.revision(),
                                                row.sourceSessionId(),
                                                row.sourceVersion()))
                        .toList();
        return new Selection(
                usePairs ? PAIRED_VERSION : VERSION,
                mode,
                since,
                scope,
                refs,
                match == null ? null : match.pair());
    }

    @Override
    @Transactional
    public List<Observation> read(long owner, Selection selection) {
        return qualify(owner, selection);
    }

    @Override
    @Transactional(propagation = Propagation.MANDATORY)
    public void lockForCommit(long owner, Selection selection) {
        qualify(owner, selection);
    }

    private List<Observation> qualify(long owner, Selection selection) {
        if (!selection.available()) return List.of();
        if (!(VERSION.equals(selection.version()) && selection.pair() == null
                        || PAIRED_VERSION.equals(selection.version()))
                || selection.references().size() > MAX_REFERENCES
                || selection.references().stream().map(Reference::id).distinct().count()
                        != selection.references().size()) throw new MemoryRevokedException();
        var locked =
                lockSources(
                        owner,
                        selection.references().stream().map(Reference::sourceSessionId).toList(),
                        selection.pair() != null);
        if (locked.containsValue(null)) throw new MemoryRevokedException();
        // 偏好变更只影响新命令；显式更正或删除还会使旧命令中的相关引用失效。
        store.preferences(owner);
        var current = new HashMap<String, Observation>();
        store.current(owner, selection.references().stream().map(Reference::id).toList())
                .forEach(row -> current.put(row.id(), row));
        var result = new ArrayList<Observation>();
        for (var ref : selection.references()) {
            var row = current.get(ref.id());
            if (row == null) throw new MemoryRevokedException();
            if (row.revision() != ref.revision()
                    || !row.sourceSessionId().equals(ref.sourceSessionId())
                    || !row.sourceVersion().equals(ref.sourceVersion())
                    || !row.sourceVersion()
                            .equals(locked.get(row.sourceSessionId()).source().version())
                    || !eligible(
                            row,
                            selection.competencies(),
                            selection.executionMode(),
                            selection.since())) throw new MemoryRevokedException();
            result.add(row);
        }
        var pair = selection.pair();
        if (pair != null
                && !pair.equals(
                        PracticeMemoryRecall.pair(
                                current.get(pair.gapId()),
                                current.get(pair.retryId()),
                                locked,
                                null))) throw new MemoryRevokedException();
        return List.copyOf(result);
    }

    private Map<String, Snapshot> lockSources(long owner, Collection<String> ids, boolean pair) {
        var result = new TreeMap<String, Snapshot>();
        ids.stream()
                .distinct()
                .sorted()
                .forEach(
                        id ->
                                result.put(
                                        id,
                                        (pair
                                                        ? sources.lockForPair(owner, id)
                                                        : sources.lock(owner, id))
                                                .orElse(null)));
        return result;
    }

    private boolean eligible(Observation row, List<String> scope, String mode, Instant since) {
        return row.status().equals("ACTIVE")
                && row.fact() != null
                && row.correction() == null
                && scope.contains(row.competencyId())
                && mode.equals(row.executionMode())
                && RUBRICS.contains(row.rubricVersion())
                && !row.createdAt().isBefore(since)
                && row.fact().evidence().stream()
                        .allMatch(e -> e.validity().name().equals("VALID"));
    }
}
