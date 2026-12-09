https://learn-mcp-step-20.uneezaismailmcp.workers.dev/mcp

## Step 20 Summary: Billing & Distribution — Charging for Your Server and Listing It

### 1. What We Built (`learn-mcp-step-20`)
- **Three Subscription Plans on Neon (`db/migrations/017_billing_plans.sql`, `018_billing_limits_update.sql`, `019_billing_hardening.sql`):**
  - `free` (**Starter Free** — `$0/mo`): `40` tool calls / `5` sales reports / `5` bulk imports per UTC month (multi-year reports require upgrade/confirmation).
  - `pro` (**Growth Pro** — `$29/mo`): `2,000` tool calls / `50` sales reports / `30` bulk imports per UTC month.
  - `team` (**Scale Team** — `$99/mo`): `10,000` tool calls / `250` sales reports / `200` bulk imports per UTC month.
- **Unit Economics & Pricing Model Assumptions (Prompt 2 — Modeled Estimates, Not Audited Actuals):**
  - *Methodology:* Costs are modeled at **100% worst-case quota utilization** across **(a) Stripe payment processing**, **(b) Variable compute, Queues/Workflows, Workers AI embeddings, and Bulk Import row storage**, and **(c) Fixed platform base amortized across `N` paying companies**. No unverified gross-margin figure is claimed as actual financial accounting.
  - **Payment Processing (Stripe Standard US Card + Billing):** `2.9% + $0.30` per charge plus optional `0.7%` Stripe Billing recurring fee -> **$1.34** max card+billing fee on Growth Pro (`$29/mo`), **$3.86** max fee on Scale Team (`$99/mo`).
  - **Fixed Monthly Platform Base (shared across all tenants):** Cloudflare Workers Paid (`$5/mo` base: `10M` reqs, `1M` DO reqs, `1M` Queue ops included) + Neon Launch (`$19/mo` base: `100` CU-hrs & `10 GiB` storage; `$0` during dev tier) = **`$24/mo` fixed base** (`$2.40/tenant` at `N=10` paying tenants, `$0.48/tenant` at `N=50`).
  - **Variable Cost Formula at 100% Max Quota Utilization (1 tenant/month):**
    `VarCost = (Calls * AvgCompute_CU_Hr * $0.14) + (AI_Queries * bge-m3_Neurons_Rate) + (Reports * Workflow_Compute) + (Bulk_Imports * Queue_Plus_RowInsert_Compute) + Storage_Overage`
    - *Starter Free (`$0/mo`, max `40` calls / `5` reports / `5` bulk imports):* `<= 40` MCP reqs + `~0.01` Neon CU-hr + up to `5` Queue batches (~`250` order rows) -> modeled variable cost **`< $0.03/tenant`** inside free allowances.
    - *Growth Pro (`$29/mo`, max `2,000` calls / `50` reports / `30` bulk imports):* assuming `~25%` (`500`) calls invoke Workers AI `@cf/baai/bge-m3` (`~100` tokens avg -> well under `$0.02`), `2,000` calls (`~0.08–0.15` Neon CU-hrs beyond base), `50` Workflow sales reports (`~0.02` CU-hrs), plus **`30` Bulk CSV Imports** (`<= 15,000` imported order rows via Cloudflare Queues `~300` queue ops + batched `INSERT INTO public.orders` / `import_row_results` ~`0.05` CU-hrs + `~5–15 MB` Postgres growth) -> modeled **variable cost `~$0.20–$0.75/tenant`**.
    - *Scale Team (`$99/mo`, max `10,000` calls / `250` reports / `200` bulk imports):* `5x` calls/reports (`~2,500` Workers AI queries, `~0.4–0.8` Neon CU-hrs) plus **`200` Bulk CSV Imports** (`<= 100,000` rows via Cloudflare Queues `~2,000` queue ops + `import_row_results` audit rows ~`0.30` CU-hrs + `~50–150 MB/mo` DB growth) -> modeled **variable cost `~$1.10–$3.20/tenant`**.
  - **Modeled Net Contribution (After Stripe Fees + Amortized `$24/mo` Base at Worst-Case 100% Usage):**
    - **Growth Pro (`$29/mo`):** At `N=10` paying tenants: `$29.00 - $1.34 (Stripe) - $0.75 (var max) - $2.40 (fixed/10)` = **`~$24.51/tenant` net**; at `N=50`: **`~$26.43/tenant` net** (modeled `~84%–91%` range).
    - **Scale Team (`$99/mo`):** At `N=10` paying tenants: `$99.00 - $3.86 (Stripe) - $3.20 (var max) - $2.40 (fixed/10)` = **`~$89.54/tenant` net**; at `N=50`: **`~$91.46/tenant` net** (modeled `~90%–92%` range).
    - *Why quotas & idempotency matter:* Capping calls (`2k`/`10k`), reports (`50`/`250`), bulk imports (`30`/`200`), and gating `spanMonths >= 12` prevents infinite loops and oversized CSV/report retries from exhausting Neon CU-hrs or Queue allowances.
- **Stripe Test-Mode Checkout, Reusable Price IDs, Signed Webhook & Hardening (`scripts/setup-stripe.mjs`, `src/billing.ts`, `src/db.ts`, `src/index.ts`, `src/security.ts`, `src/user-state.ts`):**
  - Idempotently provisioned reusable Stripe Test-Mode Products & Prices (`stockroom_pro_monthly` = `price_1UknhEAGA3ruWrVGc36rrgnm`, `stockroom_team_monthly` = `price_1UknhGAGA3ruWrVGu1fJ1ccT`) via `node scripts/setup-stripe.mjs` and configured `STRIPE_PRICE_PRO` & `STRIPE_PRICE_TEAM` via `wrangler secret put` (with inline `price_data` fallback if omitted).
  - Both Step 20 Hyperdrive bindings (`learn-mcp-step-20-shared` & `learn-mcp-step-20-enterprise`, caching disabled) connect as least-privilege `app_connector` (`rolbypassrls: false`), never `neondb_owner`.
  - `upgrade_plan` is restricted to `owner`/`admin` (`403` for `member`), rejects `sk_live_` keys outright, creates a server-side Stripe Checkout Session in test mode, stores `(org_id, session_id, target_plan_id)` in `public.checkout_sessions` under Forced RLS, and returns an MCP 2026-07-28 **URL-mode elicitation** (`inputRequired.elicitUrl`) or plain Checkout URL fallback outside the chat.
  - `POST /webhooks/stripe` (`handleStripeWebhookRequest`) verifies `Stripe-Signature` (`HMAC-SHA256` + `300s` replay window), resolves the company **only** via narrow `SECURITY DEFINER` Postgres lookup functions (`lookup_org_for_checkout_session` / `lookup_org_for_stripe_subscription`) ignoring any client/Stripe `metadata`, calls `forTenant(...)`, deduplicates `(org_id, stripe_event_id)`, uses an **atomic conditional upsert** with deterministic `(stripe_created, stripe_event_id)` tie-breaking, enforces Checkout `payment_status === "paid"` / `async_payment_succeeded` vs `async_payment_failed`, maps full Stripe subscription lifecycle statuses (`past_due` & `incomplete` capped strictly at Free `40/5/5` with no multi-year; `canceled`, `unpaid`, `incomplete_expired`, `paused` refused), and invalidates `TENANT_KV` (`org:<orgId>:billing_plan`).
  - **Company-Scoped DO Fail-Closed, Declined-Token Single-Use, Event Idempotency & Quota Rollback (`H1`, `M1`, `M2`):** `checkCompanyMonthlyQuota` fails closed (`billing_metering_unavailable`) in `production` if `USER_STATE` is missing; `enforceCostConfirmation` requires a mandatory single-use `consumeNonce` callback that consumes the nonce even when declined (`confirm=false` or declined elicitation `requestState`); all three report-launching tools (`generate_sales_report`, `start_sales_report`, `react_to_event`) route through one centralized `authorizeAndLaunchSalesReport` gate with `UserState` atomic `claimEventReportReaction` idempotency (`sales.threshold_reached` launches at most 1 report per `eventId`) and `releaseMonthlyQuota` rollback if DB/Workflow creation fails.
- **Company-Scoped Durable Object Metering & Cost Confirmation (`src/user-state.ts`, `src/index.ts`, `widgets/plan-status/`):**
  - Every company's monthly counters (`billing:usage:YYYY-MM`) live inside a strongly consistent Durable Object keyed solely by `tenantObjectName(ctx, "org")`, preventing concurrent calls from exceeding the plan limit.
  - Added `get_my_plan` and the **PlanStatus** React widget (`ui://stockroom/plan-status.html`, no checkout/card form inside the widget; uses `app.openLink` when `DIRECTORY_LISTING_MODE !== "chatgpt"`).
  - Costly reports (`spanMonths >= 12`) use `enforceCostConfirmation` (Step 16 HMAC `requestState` + form-mode `input_required` / confirmation fallback stating exact monthly report quota share).
  - Queued Queue bulk imports (`src/imports.ts`) and Workflow sales reports (`src/workflows.ts`) re-check active subscription status at runtime and stop (`refused`) if canceled mid-run.
- **Directory Distribution Readiness (`DISTRIBUTION.md`, `/privacy`, `/terms`):**
  - Completed Claude & ChatGPT directory checklists in `DISTRIBUTION.md`, live `/privacy` and `/terms` HTML routes, explicit 5-hint MCP tool annotations (`title`, `readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`) enforced via the `server.registerTool` wrapper across all `41` tools, and `DIRECTORY_LISTING_MODE="chatgpt"` support (keeps limits enforced while removing upgrade links/promotions per OpenAI Plugin Guidelines §5.1).

---

### 2. Live Cross-Client & Stripe Test-Mode Verification
- **Claude (`claude.png`–`claude-6.png`, Dark Theme):**
  - `claude.png`: `get_my_plan` rendered **Plan: Starter Free** (`Tool Calls 15/40`, `Sales Reports 5/5` 100% red bar, `Bulk Imports 0/5`) and refused the next 3-month report with `Plan limit reached (Starter Free): used 5 of 5 monthly report runs. Usage resets on 2027-01-01 UTC.` + external upgrade URL.
  - `claude-2.png`: `upgrade_plan` generated a real Stripe Test-Mode Checkout link outside the chat while explicitly keeping the company on Starter Free until webhook confirmation.
  - `claude-3.png`: After completing test-mode payment (`4242...`) via `/billing/success`, `get_my_plan` immediately reflected **Plan: Growth Pro (`$29/mo`, `Active`, `Tool Calls 15/2000`, `Sales Reports 5/50`, `Bulk Imports 0/30`)** via Stripe's signed webhook + checked `generate_sales_report` (`spanMonths: 12`).
  - `claude-4.png`: Live 12-month sales report (`year: 2026`, `spanMonths: 12`) stopped cleanly at the cost confirmation gate before starting (`"The report hasn't started yet. The server stopped at a cost check first."`, `"1 of your 50 monthly report runs"` / `2%` of Growth Pro monthly quota, one-time `confirmationToken`, awaiting explicit `"confirm"`).
  - `claude-5.png`: Replying `"confirm"` called `generate_sales_report` with the sealed token and launched/completed `Sales Report Task` (`rpt_b949c3a834264b0a`, `12 month(s)`, `100%`, `7` orders, `133` units, `PKR 2,537.00`).
  - `claude-6.png`: `get_report_status` confirmed the completed 2026 report widget and usage summary (`"That used 1 of your 50 monthly report runs."`).
- **ChatGPT (`chatgpt.png`–`chatgpt-5.png`, Light Theme):**
  - `chatgpt.png` & `chatgpt-2.png`: Starting on **Starter Free (`0/40`, `0/5`, `0/5`)**, ChatGPT queued `5` 3-month reports (`rpt_0373...`..`rpt_fe23...`) and blocked attempt #6 cleanly with `Plan limit reached (Starter Free)`.
  - `chatgpt-3.png` & `chatgpt-4.png`: Verified identical **Starter Free** `5/5` (100% red bar) widget and server `Blocked by plan limit` response (`15/40` tool calls, `5/5` reports).
  - `chatgpt-5.png`: After the Stripe Test-Mode webhook upgrade, `get_my_plan` rendered **Plan: Growth Pro (`$29/mo`, `Active`, `15/2000`, `5/50`, `0/30`)**.

---

### 3. Automated Verification Results
- `npm run db:migrate` & `npm run db:verify-rls`: `017_billing_plans.sql`, `018_billing_limits_update.sql`, and `019_billing_hardening.sql` applied on `step-20` (`neondb` and `stockroom_enterprise`); **all 19 RLS tables** passed fail-closed & cross-tenant checks as `app_connector`.
- Real Neon `step-20` narrow lookup verification (`app_connector`): direct `SELECT COUNT(*) FROM public.checkout_sessions` returned `0`, while `public.lookup_org_for_checkout_session` returned `[{"org_id":"org_demo_stockroom","target_plan_id":"pro"}]`.
- `npm run typecheck`: `0` errors across backend (`tsc` + `wrangler types`) and all `6` widgets (including `plan-status.html`).
- `npm run check:arch` (`bash scripts/check-architecture.sh`): `PASS` across `src/` and `widgets/`.
- `npm test`: **`6` test files / `40 passed (40)`** in Workers runtime (`workerd`), including expanded `test/billing/billing.spec.ts` proving all 6 billing attacks, `H1` single-use bound cost confirmation across `generate_sales_report`, `start_sales_report`, and `react_to_event` (including permanent nonce consumption on declined `confirm=false` & declined elicitation `requestState`, rejecting bare `confirm: true` and forged/wrong-args/expired/replayed tokens, charging quota once without double counting, and blocking all routes when quota is exhausted), `M1` same-event duplicate/concurrent `react_to_event` idempotency, `M2` quota release on Workflow outage, `H2` & `M1` full signed HTTP `handleStripeWebhookRequest` E2E, `M2` fail-closed `production` DO metering, and `M3` all 41 tools exporting explicit 5-hint annotations.
- `npm run eval:retrieval` (`10/10` top-3, `2/2` abstentions, `3/3` products), `npm run evals -- --dry-run` (`30` prompts / `41` tools), `npm run eval:dashboard -- --dry-run` (`20` prompts / `41` tools / `21` bindings).

---

### Done by Hand or Skipped
- **Public Directory Portal Submission & Live-Mode Stripe:** Stripe remained strictly in **Test Mode** (`sk_test_...`); public submission to Claude/ChatGPT portals and switching `DIRECTORY_LISTING_MODE` to `"chatgpt"` for OpenAI directory deployment are documented in [DISTRIBUTION.md](DISTRIBUTION.md) and verified in Vitest (`billing.spec.ts`).
- **Paid `ANTHROPIC_API_KEY` eval & paid custom domain:** Skipped under [The Quratulain Zero-Cost AI Workflow](../docs/quratulain-zero-cost-ai-workflow.md); replaced by offline checks and live passes in Claude and ChatGPT.

### Practice Answers
- **Practice:** `1 D, 2 B, 3 A, 4 C, 5 B, 6 A, 7 C, 8 D, 9 D, 10 A, 11 C, 12 B, 13 D, 14 C, 15 B`

### Reflection
- **What I learned:** Billing limits belong strictly on the server inside a company-scoped Durable Object (`org:<orgId>`), Checkout/payment belongs outside the chat via Stripe URLs, and unauthenticated Stripe webhooks must resolve tenants strictly from server-recorded session IDs rather than trusted client metadata.
- **What was hard and how I got past it:** Querying `checkout_sessions` from an unauthenticated Stripe webhook while `FORCE ROW LEVEL SECURITY` blocks empty `app.tenant_id` reads — solved cleanly with two narrow `SECURITY DEFINER` Postgres lookup functions (`lookup_org_for_checkout_session` and `lookup_org_for_stripe_subscription`) that return only the company ID before running `forTenant(...)`, plus unifying all report-starting tools (`generate_sales_report`, `start_sales_report`, `react_to_event`) behind one cost-confirmation + quota gate so no alternate tool can bypass confirmation or double-count quota.
- **What I will learn next on my own:** How to bring every skill from Steps 1–20 together in the Step 21 capstone to design, build, test with a client, and defend **Stockroom Inventory** end-to-end.
