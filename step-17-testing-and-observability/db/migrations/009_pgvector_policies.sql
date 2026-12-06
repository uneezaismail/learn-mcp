-- Migration 009: Enable pgvector, add policy_documents & policy_passages (vector 1024),
-- add product descriptions + description_embedding (vector 1024), HNSW indexes, and Forced RLS.

CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS public.policy_documents (
  org_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  title TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, document_id)
);

CREATE TABLE IF NOT EXISTS public.policy_passages (
  org_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  line_no INTEGER NOT NULL CHECK (line_no > 0),
  content TEXT NOT NULL,
  embedding vector(1024) NOT NULL,
  PRIMARY KEY (org_id, document_id, line_no),
  FOREIGN KEY (org_id, document_id) REFERENCES public.policy_documents (org_id, document_id) ON DELETE CASCADE
);

ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS description TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS description_embedding vector(1024);

-- Least-privilege grants & REVOKE TRUNCATE
REVOKE TRUNCATE ON public.policy_documents, public.policy_passages FROM PUBLIC, app_connector;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.policy_documents, public.policy_passages TO app_connector;

-- Forced Row-Level Security with NULLIF fail-closed guard
ALTER TABLE public.policy_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.policy_documents FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_policy_documents ON public.policy_documents;
CREATE POLICY tenant_isolation_policy_documents ON public.policy_documents
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

ALTER TABLE public.policy_passages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.policy_passages FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_policy_passages ON public.policy_passages;
CREATE POLICY tenant_isolation_policy_passages ON public.policy_passages
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

-- HNSW cosine distance indexes for fast approximate nearest-neighbour search
CREATE INDEX IF NOT EXISTS idx_policy_passages_embedding_hnsw
  ON public.policy_passages USING hnsw (embedding vector_cosine_ops);

CREATE INDEX IF NOT EXISTS idx_products_desc_embedding_hnsw
  ON public.products USING hnsw (description_embedding vector_cosine_ops);
