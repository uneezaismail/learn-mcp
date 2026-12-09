-- Migration 015: Transactional Outbox, Event Subscribers Index, and Deduplicated Delivery Log
-- Supports io.modelcontextprotocol/events (`order.created`, `sales.threshold_reached`)
-- with Forced Row-Level Security and idempotent delivery keys.

CREATE TABLE IF NOT EXISTS public.event_outbox (
  org_id TEXT NOT NULL REFERENCES public.tenants(org_id) ON DELETE CASCADE,
  event_id TEXT NOT NULL,
  seq BIGINT GENERATED ALWAYS AS IDENTITY,
  event_type TEXT NOT NULL CHECK (event_type IN ('order.created', 'sales.threshold_reached')),
  payload_json JSONB NOT NULL,
  started_by_user_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'queued', 'delivered', 'dlq')),
  delivery_attempts INTEGER NOT NULL DEFAULT 0 CHECK (delivery_attempts >= 0),
  last_error TEXT,
  delivered_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, event_id)
);

CREATE INDEX IF NOT EXISTS idx_event_outbox_org_seq
  ON public.event_outbox (org_id, seq DESC);

CREATE INDEX IF NOT EXISTS idx_event_outbox_org_type_month
  ON public.event_outbox (org_id, event_type, created_at DESC);

-- Tracks which users inside each company currently hold active subscriptions in their
-- UserState Durable Object so company-wide events (sales.threshold_reached, order.created)
-- can fan out to every subscribed member inside the same org without scanning D1/KV blindly.
CREATE TABLE IF NOT EXISTS public.event_subscribers (
  org_id TEXT NOT NULL REFERENCES public.tenants(org_id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  event_types JSONB NOT NULL DEFAULT '[]'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, user_id)
);

-- Records per-subscription deliveries so at-least-once Queue retries or duplicate triggers
-- never deliver the same event_id twice to the same subscription.
CREATE TABLE IF NOT EXISTS public.event_deliveries (
  org_id TEXT NOT NULL REFERENCES public.tenants(org_id) ON DELETE CASCADE,
  event_id TEXT NOT NULL,
  subscription_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  delivery_mode TEXT NOT NULL CHECK (delivery_mode IN ('poll', 'push', 'webhook')),
  status TEXT NOT NULL CHECK (status IN ('delivered', 'failed', 'deduplicated')),
  http_status INTEGER,
  error_reason TEXT,
  delivered_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (org_id, event_id, subscription_id),
  FOREIGN KEY (org_id, event_id) REFERENCES public.event_outbox(org_id, event_id) ON DELETE CASCADE
);

REVOKE TRUNCATE ON public.event_outbox, public.event_subscribers, public.event_deliveries FROM PUBLIC, app_connector;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.event_outbox, public.event_subscribers, public.event_deliveries TO app_connector;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO app_connector;

ALTER TABLE public.event_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.event_outbox FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_event_outbox ON public.event_outbox;
CREATE POLICY tenant_isolation_event_outbox ON public.event_outbox
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

ALTER TABLE public.event_subscribers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.event_subscribers FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_event_subscribers ON public.event_subscribers;
CREATE POLICY tenant_isolation_event_subscribers ON public.event_subscribers
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

ALTER TABLE public.event_deliveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.event_deliveries FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_event_deliveries ON public.event_deliveries;
CREATE POLICY tenant_isolation_event_deliveries ON public.event_deliveries
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));
