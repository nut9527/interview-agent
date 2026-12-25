\set ON_ERROR_STOP on
-- 由部署账号执行，支持已有 pgvector 数据目录原位增加全局索引。
BEGIN;
CREATE TABLE IF NOT EXISTS public.global_knowledge_manifests (
    generation TEXT PRIMARY KEY,
    document_id TEXT NOT NULL CHECK (document_id LIKE 'global:%'),
    document_version INTEGER NOT NULL CHECK (document_version > 0),
    content_sha256 TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    fragments_sha256 TEXT NOT NULL,
    chunk_count INTEGER NOT NULL CHECK (chunk_count > 0),
    published BOOLEAN NOT NULL DEFAULT false
);
CREATE TABLE IF NOT EXISTS public.global_knowledge_vectors (
    generation TEXT NOT NULL REFERENCES public.global_knowledge_manifests(generation) ON DELETE CASCADE,
    chunk_id TEXT NOT NULL,
    embedding vector(512) NOT NULL,
    PRIMARY KEY (generation, chunk_id)
);
DO $dimension$ DECLARE actual TEXT; BEGIN
    SELECT format_type(atttypid, atttypmod) INTO actual FROM pg_attribute
      WHERE attrelid='public.global_knowledge_vectors'::regclass AND attname='embedding' AND NOT attisdropped;
    IF actual IS DISTINCT FROM 'vector(512)' THEN
        RAISE EXCEPTION 'Global index requires vector(512); existing data was preserved';
    END IF;
END $dimension$;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.global_knowledge_manifests TO agent_vectors;
GRANT SELECT, INSERT ON TABLE public.global_knowledge_vectors TO agent_vectors;
COMMIT;
