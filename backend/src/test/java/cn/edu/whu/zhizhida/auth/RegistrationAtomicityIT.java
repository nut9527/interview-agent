package cn.edu.whu.zhizhida.auth;

import static org.assertj.core.api.Assertions.*;
import static org.mockito.ArgumentMatchers.*;
import static org.mockito.Mockito.*;

import cn.edu.whu.zhizhida.IntegrationTestBase;
import cn.edu.whu.zhizhida.auth.api.AuthRequest;
import cn.edu.whu.zhizhida.auth.api.AuthService;
import java.util.UUID;
import java.util.concurrent.CyclicBarrier;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.stream.IntStream;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.dao.DataAccessResourceFailureException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.context.bean.override.mockito.MockitoSpyBean;
import org.springframework.transaction.annotation.Transactional;

class RegistrationAtomicityIT extends IntegrationTestBase {
    @MockitoSpyBean SessionRepository sessions;
    @Autowired JdbcTemplate jdbc;
    @Autowired AuthService auth;

    @Test
    void concurrentRegistrationsCanIssueIndependentSessions() throws Exception {
        // 每个账号已写入、会话尚未签发时对齐四个事务，避免 BCrypt 的耗时差掩盖竞争。
        var ready = new CyclicBarrier(4);
        doAnswer(
                        invocation -> {
                            ready.await(15, TimeUnit.SECONDS);
                            return invocation.callRealMethod();
                        })
                .when(sessions)
                .create(anyString(), anyLong(), any());
        String prefix = "batch_" + UUID.randomUUID().toString().substring(0, 8);
        try (var workers = Executors.newFixedThreadPool(4)) {
            var results =
                    IntStream.range(0, 4)
                            .mapToObj(
                                    i ->
                                            workers.submit(
                                                    () ->
                                                            auth.register(
                                                                    new AuthRequest(
                                                                            prefix + i,
                                                                            "password123",
                                                                            "batch"))))
                            .toList();
            for (int i = 0; i < results.size(); i++) {
                var response = results.get(i).get(30, TimeUnit.SECONDS);
                var owner = auth.authenticate(response.token()).orElseThrow();
                assertThat(owner.username()).isEqualTo(prefix + i);
                assertThat(owner.userId()).isEqualTo(response.user().id());
            }
        }
    }

    @Test
    @Transactional
    void expiryIsEnforcedBeforeCleanupAndIssuanceDoesNotSweepOtherSessions() {
        var request =
                new AuthRequest(
                        "expiry_" + UUID.randomUUID().toString().substring(0, 8),
                        "password123",
                        "expiry");
        var first = auth.register(request);
        Long owner = first.user().id();
        jdbc.update(
                "UPDATE app_sessions SET expires_at=NOW() - INTERVAL 2 DAY WHERE user_id=?", owner);
        assertThat(auth.authenticate(first.token())).isEmpty();
        var current = auth.login(request);
        assertThat(sessionCount(owner)).isEqualTo(2);

        jdbc.batchUpdate(
                "INSERT INTO app_sessions(token_hash,user_id,expires_at) VALUES(?,?,NOW() - INTERVAL 2 DAY)",
                IntStream.range(0, 500)
                        .mapToObj(i -> new Object[] {UUID.randomUUID().toString(), owner})
                        .toList());
        assertThat(sessions.deleteExpired()).isEqualTo(500);
        assertThat(sessionCount(owner)).isGreaterThanOrEqualTo(2);
        assertThat(sessions.deleteExpired()).isPositive();
        assertThat(sessionCount(owner)).isEqualTo(1);
        assertThat(auth.authenticate(current.token()).orElseThrow().userId()).isEqualTo(owner);
    }

    private long sessionCount(Long owner) {
        return jdbc.queryForObject(
                "SELECT COUNT(*) FROM app_sessions WHERE user_id=?", Long.class, owner);
    }

    @Test
    void sessionFailureRollsBackNewAccountSoRegistrationCanBeRetried() throws Exception {
        String username = "atomic_" + UUID.randomUUID().toString().substring(0, 8);
        doThrow(new DataAccessResourceFailureException("injected session failure"))
                .when(sessions)
                .create(anyString(), anyLong(), any());
        assertThat(registerUser(username, "password123", "atomicity").getResponse().getStatus())
                .isEqualTo(500);
        assertThat(
                        jdbc.queryForObject(
                                "SELECT COUNT(*) FROM app_users WHERE username = ?",
                                Long.class,
                                username))
                .isZero();
        reset(sessions);
        assertThat(registerUser(username, "password123", "atomicity").getResponse().getStatus())
                .isEqualTo(200);
    }

    @Test
    void reservedDemoIdentityCannotBeRegistered() throws Exception {
        assertThat(registerUser("DEMO", "password123", "ordinary user").getResponse().getStatus())
                .isEqualTo(409);
    }
}
