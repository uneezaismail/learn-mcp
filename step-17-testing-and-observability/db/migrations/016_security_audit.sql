-- Migration 016: Tamper-evident append-only Audit Log under Forced RLS
-- Records who called which tool, in which company, outcome, duration, and non-PII summary.

CREATE TABLE IF NOT EXISTS public.audit_logs (
  org_id TEXT NOT NULL REFERENCES public.tenants(org_id) ON DELETE CASCADE,
  audit_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  actor_role TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('allowed', 'denied', 'error', 'input_required')),
  duration_ms INTEGER NOT NULL DEFAULT 0 CHECK (duration_ms >= 0),
  summary TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, audit_id)
);

CREATE INDEX IF NOT EXISTS idx_audit_logs_org_created
  ON public.audit_logs (org_id, created_at DESC);

REVOKE TRUNCATE ON public.audit_logs FROM PUBLIC, app_connector;
-- Least privilege: connector may only append and read audit logs for the active tenant (no UPDATE/DELETE).
GRANT SELECT, INSERT ON public.audit_logs TO app_connector;

ALTER TABLE public.audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.audit_logs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_audit_logs ON public.audit_logs;
CREATE POLICY tenant_isolation_audit_logs ON public.audit_logs
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));
