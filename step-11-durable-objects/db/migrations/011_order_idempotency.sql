-- Migration 011: Optional draft_id column + partial unique index for idempotent submit_draft retries
-- Keeps business orders in Neon under Forced RLS while preventing duplicate order creation on network retries.

ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS draft_id TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_org_draft_id
  ON public.orders (org_id, draft_id)
  WHERE draft_id IS NOT NULL;
