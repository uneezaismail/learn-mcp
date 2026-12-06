-- Migration 013: Durable sales reports table for Cloudflare Workflows
-- Supports generate_sales_report (start_sales_report, get_report_status, approve_report)
-- with idempotent (org_id, run_id) primary key and Forced Row-Level Security.

CREATE TABLE IF NOT EXISTS public.reports (
  org_id TEXT NOT NULL REFERENCES public.tenants(org_id) ON DELETE CASCADE,
  run_id TEXT NOT NULL,
  started_by_user_id TEXT NOT NULL,
  report_year INTEGER NOT NULL CHECK (report_year >= 2000 AND report_year <= 2100),
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'computing', 'awaiting_approval', 'published', 'rejected', 'refused', 'timed_out', 'failed')),
  current_step TEXT NOT NULL DEFAULT 'queued',
  row_count INTEGER NOT NULL DEFAULT 0 CHECK (row_count >= 0),
  summary_json JSONB,
  approved_by_user_id TEXT,
  refusal_reason TEXT,
  error_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  published_at TIMESTAMPTZ,
  PRIMARY KEY (org_id, run_id)
);

CREATE INDEX IF NOT EXISTS idx_reports_org_user_created
  ON public.reports (org_id, started_by_user_id, created_at DESC);

REVOKE TRUNCATE ON public.reports FROM PUBLIC, app_connector;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.reports TO app_connector;

ALTER TABLE public.reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.reports FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_reports ON public.reports;
CREATE POLICY tenant_isolation_reports ON public.reports
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));
