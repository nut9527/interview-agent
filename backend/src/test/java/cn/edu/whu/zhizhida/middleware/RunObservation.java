package cn.edu.whu.zhizhida.middleware;

import java.util.Map;
import org.springframework.jdbc.core.JdbcTemplate;

/** 只导出测试任务标识、状态与分段时间。没有开始执行的任务保留 SQL NULL。 */
final class RunObservation {
    private RunObservation() {}

    static Map<String, Object> read(JdbcTemplate db, String id) {
        return db.queryForMap(
                """
                SELECT r.id,r.operation,r.status,r.phase,r.lease_epoch AS epoch,r.error_code,
                       r.expected_turn,r.model_attempts,r.tool_executions,r.repairs,
                       JSON_UNQUOTE(JSON_EXTRACT(r.checkpoint_json,'$.stage')) AS checkpoint,
                       (SELECT MIN(TIMESTAMPDIFF(MICROSECOND,o.created_at,o.published_at))/1000.0
                         FROM interview_run_outbox o WHERE o.run_id=r.id AND o.dispatch_seq=
                           (SELECT MIN(x.dispatch_seq) FROM interview_run_outbox x WHERE x.run_id=r.id)) AS publish_ms,
                       (SELECT SUM(o.attempt_count) FROM interview_run_outbox o WHERE o.run_id=r.id) AS publish_attempts,
                       TIMESTAMPDIFF(MICROSECOND,r.created_at,r.first_started_at)/1000.0 AS queue_ms,
                       TIMESTAMPDIFF(MICROSECOND,r.first_started_at,r.updated_at)/1000.0 AS execution_ms,
                       TIMESTAMPDIFF(MICROSECOND,r.created_at,r.updated_at)/1000.0 AS total_ms,
                       (SELECT SUM(a.elapsed_ms) FROM interview_model_attempts a WHERE a.run_id=r.id) AS model_ms,
                       (SELECT COUNT(*) FROM interview_model_attempts a WHERE a.run_id=r.id AND a.status='UNKNOWN') AS unknown_attempts,
                       (SELECT COUNT(*) FROM interview_run_events e WHERE e.run_id=r.id AND e.type='turn.committed') AS commits,
                       (SELECT COUNT(*) FROM interview_sessions s WHERE s.session_id=r.session_id) AS sessions,
                       (SELECT GROUP_CONCAT(e.type ORDER BY e.seq SEPARATOR ',') FROM interview_run_events e WHERE e.run_id=r.id) AS events
                FROM interview_runs r WHERE r.id=?
                """,
                id);
    }
}
