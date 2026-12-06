-- Migration 007: Tenant registry & per-company settings (with Forced RLS)

CREATE TABLE IF NOT EXISTS public.tenants (
  org_id TEXT PRIMARY KEY,
  tier TEXT NOT NULL DEFAULT 'shared' CHECK (tier IN ('shared', 'enterprise')),
  db_binding TEXT NOT NULL DEFAULT 'HYPERDRIVE',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.company_settings (
  org_id TEXT PRIMARY KEY,
  currency TEXT NOT NULL DEFAULT 'PKR' CHECK (currency IN ('PKR', 'USD', 'EUR', 'GBP', 'AED')),
  fiscal_year_start_month INTEGER NOT NULL DEFAULT 7 CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
  sales_threshold NUMERIC(12, 2) NOT NULL DEFAULT 1000.00 CHECK (sales_threshold >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

REVOKE TRUNCATE ON public.tenants, public.company_settings FROM PUBLIC, app_connector;
GRANT SELECT, INSERT, UPDATE ON public.tenants TO app_connector;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.company_settings TO app_connector;

ALTER TABLE public.company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_settings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_company_settings ON public.company_settings;
CREATE POLICY tenant_isolation_company_settings ON public.company_settings
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

INSERT INTO public.tenants (org_id, tier, db_binding)
VALUES ('org_demo_stockroom', 'shared', 'HYPERDRIVE')
ON CONFLICT (org_id) DO NOTHING;

INSERT INTO public.company_settings (org_id, currency, fiscal_year_start_month, sales_threshold)
VALUES ('org_demo_stockroom', 'PKR', 7, 1000.00)
ON CONFLICT (org_id) DO NOTHING;
