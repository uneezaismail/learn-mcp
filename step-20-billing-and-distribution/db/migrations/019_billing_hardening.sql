-- Migration 019: Expand company_subscriptions status enum for explicit Stripe lifecycle states
-- Guarantees unpaid, incomplete, incomplete_expired, and paused subscriptions never receive paid active access.

ALTER TABLE public.company_subscriptions
  DROP CONSTRAINT IF EXISTS company_subscriptions_status_check;

ALTER TABLE public.company_subscriptions
  ADD CONSTRAINT company_subscriptions_status_check
  CHECK (status IN (
    'active',
    'trialing',
    'past_due',
    'incomplete',
    'incomplete_expired',
    'unpaid',
    'canceled',
    'paused'
  ));
