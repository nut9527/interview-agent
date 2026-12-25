CREATE TABLE knowledge_material_analyses (
    id CHAR(64) PRIMARY KEY,
    owner_id BIGINT NOT NULL,
    left_id VARCHAR(64) NOT NULL,
    left_version INT NOT NULL,
    left_hash CHAR(64) NOT NULL,
    right_id VARCHAR(64) NOT NULL,
    right_version INT NOT NULL,
    right_hash CHAR(64) NOT NULL,
    policy_version VARCHAR(40) NOT NULL,
    profile_hash CHAR(64) NOT NULL,
    model_name VARCHAR(128) NOT NULL,
    status VARCHAR(24) NOT NULL DEFAULT 'PENDING',
    queued_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    started_at DATETIME(6),
    elapsed_ms BIGINT,
    failure_code VARCHAR(48),
    usage_status VARCHAR(16) NOT NULL DEFAULT 'NOT_SENT',
    total_tokens BIGINT,
    output_json JSON,
    CONSTRAINT fk_material_left_version FOREIGN KEY (left_id,left_version)
        REFERENCES knowledge_versions(document_id,version) ON DELETE CASCADE,
    CONSTRAINT fk_material_right_version FOREIGN KEY (right_id,right_version)
        REFERENCES knowledge_versions(document_id,version) ON DELETE CASCADE,
    UNIQUE KEY uq_material_generation (owner_id,left_id,right_id,left_version,right_version,profile_hash),
    INDEX idx_material_queue (status,queued_at,id)
);
