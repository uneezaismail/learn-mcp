-- Migration 012: Bulk CSV import job tracking + idempotent order keys for Cloudflare Queues
-- Implements at-least-once consumer safety (import_row_key + PRIMARY KEY (org_id, import_id, row_no))
-- and Forced Row-Level Security matching 006/008/009/010.

ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS import_row_key TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_org_import_row_key
  ON public.orders (org_id, import_row_key)
  WHERE import_row_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.imports (
  org_id TEXT NOT NULL REFERENCES public.tenants(org_id) ON DELETE CASCADE,
  import_id TEXT NOT NULL,
  started_by_user_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'processing', 'completed', 'completed_with_errors', 'refused')),
  total_rows INTEGER NOT NULL CHECK (total_rows >= 0),
  done_rows INTEGER NOT NULL DEFAULT 0 CHECK (done_rows >= 0),
  failed_rows INTEGER NOT NULL DEFAULT 0 CHECK (failed_rows >= 0),
  refusal_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, import_id)
);

CREATE TABLE IF NOT EXISTS public.import_row_results (
  org_id TEXT NOT NULL REFERENCES public.tenants(org_id) ON DELETE CASCADE,
  import_id TEXT NOT NULL,
  row_no INTEGER NOT NULL CHECK (row_no >= 1),
  status TEXT NOT NULL CHECK (status IN ('inserted', 'failed', 'refused')),
  order_id TEXT,
  error_reason TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, import_id, row_no),
  FOREIGN KEY (org_id, import_id) REFERENCES public.imports(org_id, import_id) ON DELETE CASCADE
);

REVOKE TRUNCATE ON public.imports, public.import_row_results FROM PUBLIC, app_connector;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.imports, public.import_row_results TO app_connector;

ALTER TABLE public.imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.imports FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_imports ON public.imports;
CREATE POLICY tenant_isolation_imports ON public.imports
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

ALTER TABLE public.import_row_results ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.import_row_results FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_import_row_results ON public.import_row_results;
CREATE POLICY tenant_isolation_import_row_results ON public.import_row_results
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));
