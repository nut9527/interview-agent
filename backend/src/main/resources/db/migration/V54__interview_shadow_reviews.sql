-- One independently reviewed claim per committed answer. SENDING is never automatically resent.
CREATE TABLE interview_shadow_reviews (
    run_id VARCHAR(48) PRIMARY KEY,
    session_id VARCHAR(48) NOT NULL,
    owner_id BIGINT NOT NULL,
    round_no INT NOT NULL,
    candidate_hash CHAR(64) NOT NULL,
    policy_version VARCHAR(64) NOT NULL,
    model_name VARCHAR(128) NOT NULL,
    model_hash CHAR(64) NOT NULL,
    trigger_kind VARCHAR(32) NOT NULL,
    status VARCHAR(24) NOT NULL DEFAULT 'PENDING',
    failure_code VARCHAR(48),
    usage_status VARCHAR(16) NOT NULL DEFAULT 'NOT_SENT',
    total_tokens BIGINT,
    started_at DATETIME(6),
    elapsed_ms BIGINT,
    verdict_json TEXT,
    queued_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    INDEX idx_shadow_pending(status, queued_at),
    FOREIGN KEY (run_id) REFERENCES interview_runs(id) ON DELETE CASCADE,
    FOREIGN KEY (session_id) REFERENCES interview_sessions(session_id) ON DELETE CASCADE
);
