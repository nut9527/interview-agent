package cn.edu.whu.zhizhida.interview.execution;

import java.time.Duration;
import java.time.LocalDateTime;
import java.util.Optional;
import java.util.UUID;
import java.util.function.IntSupplier;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Repository;
import org.springframework.transaction.support.TransactionTemplate;

/**
 * 管理任务通知的持久发送记录、发布租约和重试进度。
 *
 * <p>数据库先保存发送意图，发布器再与消息代理交互；发布令牌隔离不同领取批次的迟到确认。 通知允许重复投递，任务执行资格由运行记录的租约决定。
 */
@Repository
public class RunDispatchOutbox {
    private static final Duration PUBLISH_LEASE = Duration.ofSeconds(30);

    public record Delivery(RunDispatchMessage message, String token, int attempts) {}

    private record Reservation(Delivery delivery, LocalDateTime leaseUntil) {}

    private final JdbcTemplate jdbc;
    private final TransactionTemplate tx;

    public RunDispatchOutbox(JdbcTemplate jdbc, TransactionTemplate tx) {
        this.jdbc = jdbc;
        this.tx = tx;
    }

    /**
     * 领取到期的待发通知或发布租约已过期的通知，并为此次发布生成独立令牌。
     *
     * <p>仅锁定 Outbox 行，通过 SKIP LOCKED 支持并行领取；发送和等待代理确认在事务返回后执行。
     */
    public Optional<Delivery> claim() {
        return tx.execute(
                s -> {
                    var rows =
                            jdbc.query(
                                    """
                    SELECT o.*, CURRENT_TIMESTAMP(6) AS claimed_at,
                           CASE WHEN o.status='PENDING' AND r.first_started_at IS NULL
                                THEN LEAST(r.queue_deadline, r.deadline) END AS wait_until
                    FROM interview_run_outbox o JOIN interview_runs r ON r.id=o.run_id
                    WHERE ((o.status='PENDING' AND o.next_attempt_at<=CURRENT_TIMESTAMP(6))
                        OR (o.status='SENDING' AND o.lease_until<=CURRENT_TIMESTAMP(6)))
                      AND r.status IN ('ACCEPTED','RUNNING') AND r.deadline>CURRENT_TIMESTAMP(6)
                      AND (r.first_started_at IS NOT NULL OR r.queue_deadline IS NULL
                           OR r.queue_deadline>CURRENT_TIMESTAMP(6))
                    ORDER BY o.created_at LIMIT 1 FOR UPDATE OF o SKIP LOCKED
                    """,
                                    (r, n) -> {
                                        var message =
                                                new RunDispatchMessage(
                                                        1,
                                                        r.getString("event_id"),
                                                        "AGENT_RUN_READY",
                                                        r.getString("run_id"),
                                                        r.getLong("dispatch_seq"),
                                                        r.getTimestamp("created_at").toInstant());
                                        var delivery =
                                                new Delivery(
                                                        message,
                                                        UUID.randomUUID().toString(),
                                                        r.getInt("attempt_count") + 1);
                                        return new Reservation(
                                                delivery,
                                                leaseUntil(
                                                        r.getObject(
                                                                "claimed_at", LocalDateTime.class),
                                                        r.getObject(
                                                                "wait_until",
                                                                LocalDateTime.class)));
                                    });
                    if (rows.isEmpty()) return Optional.empty();
                    var reservation = rows.getFirst();
                    var delivery = reservation.delivery();
                    jdbc.update(
                            "UPDATE interview_run_outbox SET status='SENDING',publisher_token=?,attempt_count=attempt_count+1,"
                                    + "lease_until=? WHERE event_id=?",
                            delivery.token(),
                            reservation.leaseUntil(),
                            delivery.message().eventId());
                    return Optional.of(delivery);
                });
    }

    // 使用同一次数据库读取得到的时间。首次执行前给接管和消费留出一半剩余等待时间。
    // 接管 SENDING 时恢复常规租约，避免慢回执导致剩余窗口被反复对半切分、密集重投。
    private static LocalDateTime leaseUntil(LocalDateTime now, LocalDateTime waitUntil) {
        if (waitUntil == null) return now.plus(PUBLISH_LEASE);
        var half = Duration.between(now, waitUntil).dividedBy(2);
        return now.plus(half.compareTo(PUBLISH_LEASE) < 0 ? half : PUBLISH_LEASE);
    }

    // 同一令牌也会到期。先取得行锁，再由下一条语句取数据库时间，避免用等待锁之前的时间确认或退避。
    // 确认迟到时保留可接管的 SENDING，重投沿用原事件编号，由任务租约与轮次约束保护业务提交。
    private boolean settle(Delivery delivery, IntSupplier write) {
        return Boolean.TRUE.equals(
                tx.execute(
                        status -> {
                            var locked =
                                    jdbc.queryForList(
                                            "SELECT event_id FROM interview_run_outbox"
                                                    + " WHERE event_id=? AND publisher_token=? AND status='SENDING' FOR UPDATE",
                                            String.class,
                                            delivery.message().eventId(),
                                            delivery.token());
                            return !locked.isEmpty() && write.getAsInt() == 1;
                        }));
    }

    public boolean published(Delivery delivery) {
        return settle(
                delivery,
                () ->
                        jdbc.update(
                                "UPDATE interview_run_outbox SET status='PUBLISHED',published_at=CURRENT_TIMESTAMP(6),"
                                        + "lease_until=NULL,last_error_code=NULL WHERE event_id=? AND lease_until>CURRENT_TIMESTAMP(6)",
                                delivery.message().eventId()));
    }

    public boolean retry(Delivery delivery, String code) {
        int delay = Math.min(30, 1 << Math.min(delivery.attempts(), 5));
        return settle(
                delivery,
                () ->
                        jdbc.update(
                                "UPDATE interview_run_outbox SET status='PENDING',lease_until=NULL,last_error_code=?,"
                                        + "next_attempt_at=TIMESTAMPADD(SECOND,?,CURRENT_TIMESTAMP(6)) "
                                        + "WHERE event_id=? AND lease_until>CURRENT_TIMESTAMP(6)",
                                code,
                                delay,
                                delivery.message().eventId()));
    }

    public long pending() {
        return jdbc.queryForObject(
                "SELECT COUNT(*) FROM interview_run_outbox o JOIN interview_runs r ON r.id=o.run_id "
                        + "WHERE o.status IN ('PENDING','SENDING') AND r.status IN ('ACCEPTED','RUNNING')",
                Long.class);
    }

    public double oldestPendingSeconds() {
        return jdbc.queryForObject(
                "SELECT COALESCE(GREATEST(0,TIMESTAMPDIFF(MICROSECOND,MIN(o.created_at),"
                        + "CURRENT_TIMESTAMP(6))/1000000.0),0) FROM interview_run_outbox o JOIN interview_runs r ON r.id=o.run_id "
                        + "WHERE o.status IN ('PENDING','SENDING') AND r.status IN ('ACCEPTED','RUNNING')",
                Double.class);
    }
}
