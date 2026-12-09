-- Migration 018: Tune Starter Free plan report & bulk-import monthly quotas cleanly
UPDATE public.billing_plans
SET monthly_reports_limit = 5,
    monthly_imports_limit = 5
WHERE plan_id = 'free';
