-- 独立的全局资料。来源元数据保留每次版本，正文按规范化 SHA-256 唯一保存。
CREATE TABLE global_knowledge_state (
    singleton TINYINT PRIMARY KEY,
    revision BIGINT NOT NULL
);
INSERT INTO global_knowledge_state VALUES (1, 0);

CREATE TABLE global_knowledge_documents (
    content_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
    body LONGTEXT NOT NULL,
    created_at TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6)
);

CREATE TABLE global_knowledge_versions (
    source_key VARCHAR(96) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    version_no INT NOT NULL,
    raw_hash CHAR(64) CHARACTER SET ascii NOT NULL,
    content_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    metadata_json JSON NOT NULL,
    created_at TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    PRIMARY KEY (source_key, version_no),
    FOREIGN KEY (content_hash) REFERENCES global_knowledge_documents(content_hash)
);

CREATE TABLE global_knowledge_sources (
    source_key VARCHAR(96) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
    version_no INT NOT NULL,
    missing BOOLEAN NOT NULL DEFAULT FALSE,
    FOREIGN KEY (source_key, version_no) REFERENCES global_knowledge_versions(source_key, version_no)
);

-- 同一向量代际仅一个任务；过期租约可回收，旧持有者不能确认新任务。
CREATE TABLE global_knowledge_index_jobs (
    generation CHAR(64) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
    content_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    state VARCHAR(16) NOT NULL,
    attempts INT NOT NULL DEFAULT 0,
    lease_id CHAR(36) NULL,
    available_at TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
    updated_at TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
    INDEX global_jobs_due (state, available_at),
    FOREIGN KEY (content_hash) REFERENCES global_knowledge_documents(content_hash)
);
