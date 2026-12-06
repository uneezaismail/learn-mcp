-- Migration 014: Extend public.reports for MCP Tasks progress tracking,
-- >1-year span input_required elicitation state, and cancellation metadata.

ALTER TABLE public.reports
  DROP CONSTRAINT IF EXISTS reports_status_check;

ALTER TABLE public.reports
  ADD CONSTRAINT reports_status_check
  CHECK (
    status IN (
      'queued',
      'computing',
      'input_required',
      'awaiting_approval',
      'published',
      'rejected',
      'refused',
      'cancelled',
      'timed_out',
      'failed'
    )
  );

ALTER TABLE public.reports
  ADD COLUMN IF NOT EXISTS start_date DATE,
  ADD COLUMN IF NOT EXISTS end_date DATE,
  ADD COLUMN IF NOT EXISTS span_months INTEGER NOT NULL DEFAULT 12 CHECK (span_months >= 1 AND span_months <= 120),
  ADD COLUMN IF NOT EXISTS progress_pct INTEGER NOT NULL DEFAULT 0 CHECK (progress_pct >= 0 AND progress_pct <= 100),
  ADD COLUMN IF NOT EXISTS stage_label TEXT NOT NULL DEFAULT 'Queued',
  ADD COLUMN IF NOT EXISTS input_requests_json JSONB,
  ADD COLUMN IF NOT EXISTS request_state_nonce TEXT,
  ADD COLUMN IF NOT EXISTS cancelled_reason TEXT;
