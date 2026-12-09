-- Migration 017: Billing Plans, Company Subscriptions, Stripe Checkout Sessions & Idempotent Webhook Events
-- Enforces Forced RLS on all per-company billing records with narrow SECURITY DEFINER session/subscription lookups
-- for unauthenticated verified Stripe webhooks.

CREATE TABLE IF NOT EXISTS public.billing_plans (
  plan_id TEXT PRIMARY KEY CHECK (plan_id IN ('free', 'pro', 'team')),
  display_name TEXT NOT NULL,
  price_cents INTEGER NOT NULL CHECK (price_cents >= 0),
  currency TEXT NOT NULL DEFAULT 'usd',
  monthly_tool_calls_limit INTEGER NOT NULL CHECK (monthly_tool_calls_limit > 0),
  monthly_reports_limit INTEGER NOT NULL CHECK (monthly_reports_limit > 0),
  monthly_imports_limit INTEGER NOT NULL CHECK (monthly_imports_limit > 0),
  allow_multi_year_reports BOOLEAN NOT NULL DEFAULT FALSE,
  stripe_lookup_key TEXT,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO public.billing_plans (
  plan_id,
  display_name,
  price_cents,
  currency,
  monthly_tool_calls_limit,
  monthly_reports_limit,
  monthly_imports_limit,
  allow_multi_year_reports,
  stripe_lookup_key,
  is_active
)
VALUES
  ('free', 'Starter Free', 0, 'usd', 40, 5, 5, FALSE, 'stockroom_free_monthly', TRUE),
  ('pro', 'Growth Pro', 2900, 'usd', 2000, 50, 30, TRUE, 'stockroom_pro_monthly', TRUE),
  ('team', 'Scale Team', 9900, 'usd', 10000, 250, 200, TRUE, 'stockroom_team_monthly', TRUE)
ON CONFLICT (plan_id) DO UPDATE SET
  display_name = EXCLUDED.display_name,
  price_cents = EXCLUDED.price_cents,
  monthly_tool_calls_limit = EXCLUDED.monthly_tool_calls_limit,
  monthly_reports_limit = EXCLUDED.monthly_reports_limit,
  monthly_imports_limit = EXCLUDED.monthly_imports_limit,
  allow_multi_year_reports = EXCLUDED.allow_multi_year_reports,
  stripe_lookup_key = EXCLUDED.stripe_lookup_key,
  is_active = EXCLUDED.is_active;

GRANT SELECT ON public.billing_plans TO app_connector;

CREATE TABLE IF NOT EXISTS public.company_subscriptions (
  org_id TEXT PRIMARY KEY REFERENCES public.tenants(org_id) ON DELETE CASCADE,
  plan_id TEXT NOT NULL DEFAULT 'free' REFERENCES public.billing_plans(plan_id),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'past_due', 'canceled', 'trialing')),
  stripe_customer_id TEXT,
  stripe_subscription_id TEXT,
  last_stripe_event_created BIGINT NOT NULL DEFAULT 0,
  last_stripe_event_id TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_company_subscriptions_stripe_sub
  ON public.company_subscriptions (stripe_subscription_id)
  WHERE stripe_subscription_id IS NOT NULL;

GRANT SELECT, INSERT, UPDATE ON public.company_subscriptions TO app_connector;

ALTER TABLE public.company_subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_subscriptions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_company_subscriptions ON public.company_subscriptions;
CREATE POLICY tenant_isolation_company_subscriptions ON public.company_subscriptions
  USING (
    org_id = NULLIF(current_setting('app.tenant_id', true), '')
    OR (
      current_setting('app.billing_lookup_role', true) = 'webhook_resolver'
      AND stripe_subscription_id IS NOT NULL
      AND stripe_subscription_id = NULLIF(current_setting('app.lookup_subscription_id', true), '')
    )
  )
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

-- Seed default 'free' subscription for existing tenants cleanly before caller queries run
INSERT INTO public.company_subscriptions (org_id, plan_id, status)
SELECT org_id, 'free', 'active'
FROM public.tenants
ON CONFLICT (org_id) DO NOTHING;

CREATE TABLE IF NOT EXISTS public.checkout_sessions (
  org_id TEXT NOT NULL REFERENCES public.tenants(org_id) ON DELETE CASCADE,
  session_id TEXT NOT NULL,
  target_plan_id TEXT NOT NULL REFERENCES public.billing_plans(plan_id),
  created_by_user_id TEXT NOT NULL,
  checkout_url TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'completed', 'expired', 'canceled')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ,
  PRIMARY KEY (org_id, session_id),
  CONSTRAINT uq_checkout_sessions_session_id UNIQUE (session_id)
);

GRANT SELECT, INSERT, UPDATE ON public.checkout_sessions TO app_connector;

ALTER TABLE public.checkout_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.checkout_sessions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_checkout_sessions ON public.checkout_sessions;
CREATE POLICY tenant_isolation_checkout_sessions ON public.checkout_sessions
  USING (
    org_id = NULLIF(current_setting('app.tenant_id', true), '')
    OR (
      current_setting('app.billing_lookup_role', true) = 'webhook_resolver'
      AND session_id = NULLIF(current_setting('app.lookup_session_id', true), '')
    )
  )
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

CREATE TABLE IF NOT EXISTS public.stripe_webhook_events (
  org_id TEXT NOT NULL REFERENCES public.tenants(org_id) ON DELETE CASCADE,
  stripe_event_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  stripe_created BIGINT NOT NULL,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, stripe_event_id)
);

GRANT SELECT, INSERT ON public.stripe_webhook_events TO app_connector;

ALTER TABLE public.stripe_webhook_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.stripe_webhook_events FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_stripe_webhook_events ON public.stripe_webhook_events;
CREATE POLICY tenant_isolation_stripe_webhook_events ON public.stripe_webhook_events
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

-- Narrow SECURITY DEFINER lookup 1: returns ONLY (org_id, target_plan_id) for one stored Stripe Checkout session ID.
CREATE OR REPLACE FUNCTION public.lookup_org_for_checkout_session(p_session_id TEXT)
RETURNS TABLE (org_id TEXT, target_plan_id TEXT)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF p_session_id IS NULL OR length(trim(p_session_id)) = 0 THEN
    RETURN;
  END IF;
  PERFORM set_config('app.billing_lookup_role', 'webhook_resolver', true);
  PERFORM set_config('app.lookup_session_id', trim(p_session_id), true);
  RETURN QUERY
    SELECT cs.org_id, cs.target_plan_id
    FROM public.checkout_sessions cs
    WHERE cs.session_id = trim(p_session_id)
    LIMIT 1;
  PERFORM set_config('app.lookup_session_id', '', true);
  PERFORM set_config('app.billing_lookup_role', '', true);
END;
$$;

REVOKE ALL ON FUNCTION public.lookup_org_for_checkout_session(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.lookup_org_for_checkout_session(TEXT) TO app_connector;

-- Narrow SECURITY DEFINER lookup 2: returns ONLY (org_id, plan_id) for one stored Stripe subscription ID.
CREATE OR REPLACE FUNCTION public.lookup_org_for_stripe_subscription(p_subscription_id TEXT)
RETURNS TABLE (org_id TEXT, plan_id TEXT)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF p_subscription_id IS NULL OR length(trim(p_subscription_id)) = 0 THEN
    RETURN;
  END IF;
  PERFORM set_config('app.billing_lookup_role', 'webhook_resolver', true);
  PERFORM set_config('app.lookup_subscription_id', trim(p_subscription_id), true);
  RETURN QUERY
    SELECT s.org_id, s.plan_id
    FROM public.company_subscriptions s
    WHERE s.stripe_subscription_id = trim(p_subscription_id)
    LIMIT 1;
  PERFORM set_config('app.lookup_subscription_id', '', true);
  PERFORM set_config('app.billing_lookup_role', '', true);
END;
$$;

REVOKE ALL ON FUNCTION public.lookup_org_for_stripe_subscription(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.lookup_org_for_stripe_subscription(TEXT) TO app_connector;
