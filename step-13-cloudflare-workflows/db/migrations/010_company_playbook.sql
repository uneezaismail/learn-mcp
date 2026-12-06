-- Migration 010: Per-company playbook settings stored in Neon under Forced RLS
-- Served dynamically via Skills over MCP (skill://company-playbook/SKILL.md) as inert data.

CREATE TABLE IF NOT EXISTS public.company_playbooks (
  org_id TEXT PRIMARY KEY,
  sales_target TEXT NOT NULL DEFAULT 'Maintain balanced monthly wholesale and retail order growth.',
  product_terms TEXT NOT NULL DEFAULT 'Apply standard company discount and credit policy limits.',
  signoff_steps TEXT NOT NULL DEFAULT 'Obtain sales manager review before approving non-standard rebates.',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Least-privilege grants & REVOKE TRUNCATE
REVOKE TRUNCATE ON public.company_playbooks FROM PUBLIC, app_connector;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.company_playbooks TO app_connector;

-- Forced Row-Level Security with NULLIF fail-closed guard
ALTER TABLE public.company_playbooks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_playbooks FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_company_playbooks ON public.company_playbooks;
CREATE POLICY tenant_isolation_company_playbooks ON public.company_playbooks
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));
