-- Migration 008: Harden RLS policies with NULLIF(..., '') so empty strings also fail closed

DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['categories', 'customers', 'products', 'orders', 'order_items', 'company_settings']
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation_%I ON public.%I', tbl, tbl);
    EXECUTE format(
      'CREATE POLICY tenant_isolation_%I ON public.%I USING (org_id = NULLIF(current_setting(''app.tenant_id'', true), '''')) WITH CHECK (org_id = NULLIF(current_setting(''app.tenant_id'', true), ''''))',
      tbl, tbl
    );
  END LOOP;
END
$$;

DROP POLICY IF EXISTS tenant_isolation_flat_sales ON staging.flat_sales;
CREATE POLICY tenant_isolation_flat_sales ON staging.flat_sales
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));
