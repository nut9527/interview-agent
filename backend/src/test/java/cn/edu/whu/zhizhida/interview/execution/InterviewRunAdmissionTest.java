package cn.edu.whu.zhizhida.interview.execution;

import static org.assertj.core.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

import cn.edu.whu.zhizhida.auth.api.CurrentUserProvider;
import cn.edu.whu.zhizhida.common.BusinessException;
import cn.edu.whu.zhizhida.common.JsonFingerprint;
import cn.edu.whu.zhizhida.interview.InterviewRunModel;
import cn.edu.whu.zhizhida.interview.InterviewSessionRepository;
import cn.edu.whu.zhizhida.interview.InterviewSourceGuard;
import cn.edu.whu.zhizhida.interview.InterviewStateMachine;
import cn.edu.whu.zhizhida.interview.api.InterviewRun;
import cn.edu.whu.zhizhida.interview.api.InterviewService.InterviewStartRequest;
import cn.edu.whu.zhizhida.learning.api.PracticeMemoryAccess;
import cn.edu.whu.zhizhida.quota.RedisSubmissionRateLimiter;
import java.util.List;
import java.util.Optional;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.dao.CannotAcquireLockException;
import org.springframework.dao.PessimisticLockingFailureException;
import org.springframework.transaction.support.TransactionSynchronizationManager;
import tools.jackson.databind.json.JsonMapper;

class InterviewRunAdmissionTest {
    final InterviewRunStore store = mock(InterviewRunStore.class);
    final CurrentUserProvider users = mock(CurrentUserProvider.class);
    final RedisSubmissionRateLimiter limiter = mock(RedisSubmissionRateLimiter.class);
    final ObjectProvider<RedisSubmissionRateLimiter> provider = mock(ObjectProvider.class);
    final JsonMapper json = new JsonMapper();
    final InterviewRunService service =
            new InterviewRunService(
                    users,
                    store,
                    mock(InterviewStateMachine.class),
                    mock(InterviewSessionRepository.class),
                    mock(InterviewRunModel.class),
                    json,
                    "TOOL",
                    mock(InterviewSourceGuard.class),
                    mock(PracticeMemoryAccess.class),
                    provider);
    final InterviewRun.Start request =
            new InterviewRun.Start(
                    "command",
                    json.readValue(
                            "{\"targetRole\":\"Java\",\"totalRounds\":3}",
                            InterviewStartRequest.class));
    final InterviewRun.Answer answer = new InterviewRun.Answer("answer_001", 2, "我只按日志编号递增查询。");
    final String intent =
            JsonFingerprint.sha(json.valueToTree(List.of("session", 2, answer.answer())));

    InterviewRunAdmissionTest() {
        when(users.requireUserId()).thenReturn(42L);
        when(provider.getIfAvailable()).thenReturn(limiter);
    }

    @Test
    void newCommandUsesLimiterBeforeAcceptance() {
        service.admitStart(request);
        verify(limiter).require(42);
        verify(store, never()).accept(any());
    }

    @Test
    void acceptedReplayRemainsAvailableWithoutRedis() {
        var row = mock(InterviewRunStore.Row.class);
        when(row.requestHash())
                .thenReturn(
                        InterviewRunStore.sha(
                                cn.edu.whu.zhizhida.common.JsonFingerprint.canonical(
                                                json.valueToTree(request.configuration()))
                                        .toString()));
        when(store.command(42, "START", "command")).thenReturn(Optional.of(row));
        service.admitStart(request);
        verifyNoInteractions(limiter);
    }

    @Test
    void reusedKeyWithDifferentInputConflictsBeforeRedis() {
        var row = mock(InterviewRunStore.Row.class);
        when(row.requestHash()).thenReturn("different");
        when(store.command(42, "START", "command")).thenReturn(Optional.of(row));
        assertThatThrownBy(() -> service.admitStart(request))
                .isInstanceOfSatisfying(
                        BusinessException.class,
                        ex -> assertThat(ex.status().value()).isEqualTo(409));
        verifyNoInteractions(limiter);
    }

    @Test
    void retryUsesTheOriginalAnswerCommandAndChecksRedisOnlyOnce() {
        var row = mock(InterviewRunStore.Row.class);
        var accepted = mock(InterviewRun.class);
        when(row.view()).thenReturn(accepted);
        when(store.accept(
                        eq(42L),
                        eq("ANSWER"),
                        eq("answer_001"),
                        eq(intent),
                        eq("session"),
                        eq(2),
                        any()))
                .thenThrow(new CannotAcquireLockException("locked"))
                .thenReturn(row);

        assertThat(service.answer("session", answer)).isSameAs(accepted);
        verifyAnswerAttempts(2);
    }

    @Test
    void persistentLockFailureStopsAfterTwoRetries() {
        var locked = new CannotAcquireLockException("locked");
        failAcceptance(locked);
        assertThatThrownBy(() -> service.answer("session", answer)).isSameAs(locked);
        verifyAnswerAttempts(3);
    }

    @Test
    void doNotRestartAnOuterTransaction() {
        var locked = new CannotAcquireLockException("locked");
        failAcceptance(locked);
        boolean previous = TransactionSynchronizationManager.isActualTransactionActive();
        TransactionSynchronizationManager.setActualTransactionActive(true);
        try {
            assertThatThrownBy(() -> service.answer("session", answer)).isSameAs(locked);
        } finally {
            TransactionSynchronizationManager.setActualTransactionActive(previous);
        }
        verifyAnswerAttempts(1);
    }

    @Test
    void unrelatedLockFailureIsNotRetried() {
        var other = new PessimisticLockingFailureException("other");
        failAcceptance(other);
        assertThatThrownBy(() -> service.answer("session", answer)).isSameAs(other);
        verifyAnswerAttempts(1);
    }

    @Test
    void interruptedBackoffPreservesInterruptAndStopsBeforeReopeningAcceptance() {
        var locked = new CannotAcquireLockException("locked");
        failAcceptance(locked);
        Thread.currentThread().interrupt();
        try {
            assertThatThrownBy(() -> service.answer("session", answer)).isSameAs(locked);
            assertThat(Thread.currentThread().isInterrupted()).isTrue();
        } finally {
            Thread.interrupted();
        }
        verifyAnswerAttempts(1);
    }

    private void failAcceptance(RuntimeException failure) {
        when(store.accept(
                        eq(42L),
                        eq("ANSWER"),
                        eq("answer_001"),
                        eq(intent),
                        eq("session"),
                        eq(2),
                        any()))
                .thenThrow(failure);
    }

    private void verifyAnswerAttempts(int count) {
        verify(limiter).require(42L);
        verify(store).command(42L, "ANSWER", "answer_001");
        verify(store, times(count))
                .accept(
                        eq(42L),
                        eq("ANSWER"),
                        eq("answer_001"),
                        eq(intent),
                        eq("session"),
                        eq(2),
                        any());
        verifyNoMoreInteractions(store, limiter);
    }
}
