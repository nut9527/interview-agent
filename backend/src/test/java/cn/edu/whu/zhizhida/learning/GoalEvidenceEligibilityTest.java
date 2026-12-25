package cn.edu.whu.zhizhida.learning;

import static org.assertj.core.api.Assertions.*;
import static org.mockito.Mockito.*;

import cn.edu.whu.zhizhida.common.MemoryRevokedException;
import cn.edu.whu.zhizhida.common.UserInputException;
import cn.edu.whu.zhizhida.evaluation.api.AssessmentResult;
import cn.edu.whu.zhizhida.learning.api.LearningMemory;
import cn.edu.whu.zhizhida.learning.api.PracticeEvidenceSource;
import cn.edu.whu.zhizhida.learning.api.PracticeMemoryAccess;
import java.time.Instant;
import java.time.temporal.ChronoUnit;
import java.util.*;
import org.junit.jupiter.api.Test;

class GoalEvidenceEligibilityTest {
    final LearningMemoryStore store = mock(LearningMemoryStore.class);
    final PracticeEvidenceSource sources = mock(PracticeEvidenceSource.class);
    final GoalHistory history = new GoalHistory(store, sources);
    final PracticeMemoryAccess.Reference ref =
            new PracticeMemoryAccess.Reference("obs", 2, "session", "v1");
    final Instant now = Instant.now();
    final LearningMemory.Fact fact = fact(1, AssessmentResult.Validity.VALID);

    LearningMemory.Fact fact(long owner, AssessmentResult.Validity validity) {
        var evidence =
                new AssessmentResult.Evidence(
                        "e", owner, "answer", "session", "v1", "hash", null, 0, 1, "证", now,
                        validity);
        return new LearningMemory.Fact(
                1,
                "java",
                "reasoning",
                "qualitative-v1",
                "deepseek",
                null,
                null,
                List.of(evidence));
    }

    LearningMemory.Observation observation(String fault) {
        return new LearningMemory.Observation(
                "obs",
                fault.equals("session") ? "other" : "session",
                fault.equals("version") ? "v2" : "v1",
                1,
                fault.equals("skill") ? "sql" : "java",
                "reasoning",
                fault.equals("rubric") ? "old" : "qualitative-v1",
                fault.equals("mock") ? "mock" : "deepseek",
                fault.equals("removed") ? "REMOVED" : "ACTIVE",
                fault.equals("changed") ? 3 : 2,
                switch (fault) {
                    case "missing" -> null;
                    case "foreign" -> fact(2, AssessmentResult.Validity.VALID);
                    case "revoked" -> fact(1, AssessmentResult.Validity.REVOKED);
                    default -> fact;
                },
                fault.equals("corrected") ? "已更正" : null,
                fault.equals("expired") ? now.minus(181, ChronoUnit.DAYS) : now);
    }

    void authorize() {
        when(store.personalizationEnabled(1)).thenReturn(true);
        when(store.preferences(1)).thenReturn(new LearningMemory.Preferences(true, 1));
        when(sources.lock(1, "session"))
                .thenReturn(
                        Optional.of(
                                new PracticeEvidenceSource.Snapshot(
                                        new PracticeEvidenceSource.SourceRef(1, "session", "v1"),
                                        List.of(fact))));
    }

    @Test
    void sessionChoiceFiltersBySkillSourceStatusProviderAndAgeBeforeLocking() {
        assertThat(history.forSessions(1, "java", Set.of("session"))).isEmpty();
        verify(store, never()).recent(1);
        authorize();
        var rows =
                List.of("skill", "session", "removed", "missing", "mock", "expired", "valid")
                        .stream()
                        .map(this::observation)
                        .toList();
        when(store.recent(1)).thenReturn(rows);
        when(store.current(1, "obs")).thenReturn(List.of(observation("valid")));
        assertThat(history.forSessions(1, "java", Set.of("session"))).containsExactly(ref);
        verify(sources).lock(1, "session");
        verifyNoMoreInteractions(sources);
    }

    @Test
    void eachChangedOrRevokedSourceInvalidatesTheFrozenReference() {
        authorize();
        for (var fault :
                List.of(
                        "changed",
                        "session",
                        "version",
                        "removed",
                        "missing",
                        "corrected",
                        "mock",
                        "rubric",
                        "expired",
                        "foreign",
                        "revoked")) {
            when(store.current(1, "obs")).thenReturn(List.of(observation(fault)));
            assertThatThrownBy(() -> history.qualify(1, List.of(ref)))
                    .as(fault)
                    .isInstanceOf(MemoryRevokedException.class);
        }
        when(store.current(1, "obs")).thenReturn(List.of());
        assertThatThrownBy(() -> history.qualify(1, List.of(ref)))
                .isInstanceOf(MemoryRevokedException.class);
        when(store.current(1, "obs")).thenReturn(List.of(observation("valid")));
        when(sources.lock(1, "session")).thenReturn(Optional.empty());
        assertThatThrownBy(() -> history.qualify(1, List.of(ref)))
                .isInstanceOf(MemoryRevokedException.class);
    }

    @Test
    void explicitSelectionRequiresConsentUniqueIdsAndSameCompetency() {
        var ids = List.of("obs");
        assertThat(history.freeze(1, "java", List.of())).isEmpty();
        assertThatThrownBy(() -> history.freeze(1, "java", ids))
                .isInstanceOf(UserInputException.class);
        authorize();
        assertThatThrownBy(() -> history.freeze(1, "java", List.of("obs", "obs")))
                .isInstanceOf(UserInputException.class);
        assertThatThrownBy(() -> history.freeze(1, "java", Collections.nCopies(21, "obs")))
                .isInstanceOf(UserInputException.class);
        assertThatThrownBy(() -> history.qualify(1, Collections.nCopies(21, ref)))
                .isInstanceOf(MemoryRevokedException.class);
        var row = observation("valid");
        when(store.get(1, "obs")).thenReturn(row);
        when(store.current(1, "obs")).thenReturn(List.of(row));
        assertThat(history.freeze(1, "java", ids)).containsExactly(ref);
        assertThatThrownBy(() -> history.freeze(1, "sql", ids))
                .isInstanceOf(UserInputException.class);
        when(store.preferences(1)).thenReturn(new LearningMemory.Preferences(false, 2));
        assertThatThrownBy(() -> history.qualify(1, List.of(ref)))
                .isInstanceOf(MemoryRevokedException.class);
    }
}
