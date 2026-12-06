https://learn-mcp-step-13.uneezaismail56.workers.dev/mcp

# Step 13 — Durable Jobs with Cloudflare Workflows

## Deployment Summary

- **Worker:** `learn-mcp-step-13` (Version ID `2d006096-d6dd-434e-9929-322c18217af0`, Cloudflare account `b144d74cb03b9fada4a27f2d45a06f2f`)
- **Live MCP URL:** `https://learn-mcp-step-13.uneezaismail56.workers.dev/mcp`
- **Compatibility Date:** `2026-12-06` (UTC)
- **Workflow Binding (`wrangler.jsonc`):**
  - `SALES_REPORT_WORKFLOW` → `learn-mcp-step-13-generate-sales-report` (class `GenerateSalesReportWorkflow`)
  - Approval event type: `report-approval` (timeout `7 days`)
- **Queues (`wrangler.jsonc`):**
  - Producer & Consumer (`ORDER_IMPORTS_QUEUE`): `learn-mcp-step-13-order-imports` (DLQ: `learn-mcp-step-13-order-imports-dlq`)
- **Durable Object Binding:** `USER_STATE` → class `UserState` (SQLite migration `v1`)
- **D1 Auth Database:** `learn-mcp-step-13-auth` (`fc34d8b7-b13a-4d7e-b710-c9065afc5d96`, remote `0001_better_auth.sql` & `0002_sso.sql` applied)
- **Workers KV (`TENANT_KV`):** `c0277c535fcd430cafb0cef761a83c7b`
- **Neon Project & Branch:** New Neon project, branch `step-13` (parent `production`), with `001`–`013_sales_reports.sql` applied to both `neondb` and `stockroom_enterprise`
- **Hyperdrive Configs (`--caching-disabled=true`):**
  - `HYPERDRIVE` (`learn-mcp-step-13-shared`): `ba73158d5ccd435ba776091b90aede57`
  - `HYPERDRIVE_ENTERPRISE` (`learn-mcp-step-13-enterprise`): `c3879e84e45249a0b75b4711ae025d79`
- **Worker Secrets:** Only `BETTER_AUTH_SECRET`

---

## Workflows Architecture (`GenerateSalesReportWorkflow`)

### 1. Named Steps, Pagination & Idempotency
- **`start_sales_report`:** Checks write rate limits & caller role (`owner`, `admin`, `member`), creates an initial `queued` row in `public.reports` under Forced RLS (`PRIMARY KEY (org_id, run_id)`), launches `SALES_REPORT_WORKFLOW.create({ id: runId, params: { envelope, reportYear } })`, and returns `runId` immediately.
- **`GenerateSalesReportWorkflow` (`src/workflows.ts`):**
  1. `init-report-record`: Re-checks starter membership in D1 and upserts `public.reports` to `computing` / `fetching_sales` idempotently (`ON CONFLICT (org_id, run_id) DO UPDATE`).
  2. `fetch-sales-page-1`, `fetch-sales-page-2`, …: Reads non-cancelled sales lines for `reportYear` in deterministic `100`-row pages (`ORDER BY o.order_date, o.order_id, oi.line_no LIMIT $4 OFFSET $5`) via `forTenant` (Forced RLS).
  3. `compute-report-totals`: Aggregates monthly totals, top 10 products, and top 10 customers into a compact `SalesReportSummary`.
  4. `save-report-awaiting-approval`: Updates `public.reports` keyed by `(org_id, run_id)` with `status = 'awaiting_approval'` and `summary_json`.
  5. `wait-for-manager-approval`: Calls `step.waitForEvent("wait-for-manager-approval", { type: "report-approval", timeout: "7 days" })`, hibernating at zero CPU until `approve_report` fires `instance.sendEvent(...)` (or marks `timed_out` cleanly on timeout).
  6. `publish-approved-report`: Re-checks D1 at runtime **right before publishing** that (a) the approver is still an `owner` or `admin` of `envelope.orgId` and (b) the starter is still an active member of `envelope.orgId`. If either lost permission, sets `status = 'refused'` with `refusal_reason` and never publishes; otherwise updates `status = 'published'` with `published_at = COALESCE(published_at, NOW())`.

### 2. Status & Approval Tools
- **`get_report_status`:** Reads `public.reports` strictly scoped to `org_id = $1 AND run_id = $2` (plus optional `SALES_REPORT_WORKFLOW.get(runId).status()`) and returns current step, concise summary totals, and actionable next steps. Cross-company lookups return `Not found`.
- **`approve_report`:** Enforces `owner`/`admin` role (`403` otherwise), confirms `runId` exists in caller's company (`Not found` across companies) and is `awaiting_approval`, then delivers `{ type: "report-approval", payload }` to the paused Workflow instance.

---

## Verification Evidence

- **`npm run db:migrate` & `npm run db:verify-rls`:** Migrations `001`–`013_sales_reports.sql` applied on `shared (step-13)` & `enterprise (step-13-enterprise)`; all **12 RLS tables** (`categories`, `customers`, `products`, `orders`, `order_items`, `company_settings`, `company_playbooks`, `policy_documents`, `policy_passages`, `imports`, `import_row_results`, `reports`) passed fail-closed & attacker checks as `app_connector` (`NOBYPASSRLS`).
- **`npm run typecheck`:** `build:skills`, `build:widgets`, `tsc -p widgets/tsconfig.json`, `wrangler types`, and `tsc` **passed** (`0` errors).
- **`npm test` (`workerd` Vitest + retrieval eval):**
  - `test/tenancy/isolation.spec.ts`: **11/11 passed** (including Workflow cross-company `get_report_status`/`approve_report` refusal, `403` non-admin approval, approver demotion to `'member'` between `approve_report` and `publish-approved-report` refusing publication, and starter removal before publish refusing publication)
  - `test/index.spec.ts`: **10/10 passed** (including 125-row paginated Workflow execution across 2 pages, step-cache replay idempotency proving finished steps never re-run, `approve_report` -> `published`, `waitForEvent` timeout -> `timed_out`, and `013_sales_reports.sql` Forced RLS checks)
  - `eval:retrieval` (`USE_TEST_EMBEDDER=1`): **10/10** top-3 hits, **2/2** correct abstentions, **3/3** product hybrid hits.
- **Live HTTP Endpoint Probes:** `/health` (`200`), PRM (`200`), OAuth AS (`200`), `/login` (`200`), `/consent` (`200`), `/invitations` (`200`), unauthenticated `POST /mcp` (`401`), unauthenticated `GET /api/auth/sso/providers` (`401`).

---

## Live Client Testing

- **Claude (`claude.png`):** Verified live on `https://learn-mcp-step-13.uneezaismail56.workers.dev/mcp` — natural prompts created 2 orders (`ORD-MXBOYRKP-IP12`, `ORD-MXBOYUR2-9OW6`), started `GenerateSalesReportWorkflow` (`rpt_2062d0c27e284111`), computed totals (`2 orders, 6 units, 134.00`), paused in `awaiting_approval`, approved via `approve_report`, and confirmed `published` via `get_report_status`.
- **ChatGPT (`chatgpt.png`, `chatgpt-2.png`):** Verified live on `https://learn-mcp-step-13.uneezaismail56.workers.dev/mcp` — natural prompt started & checked `rpt_3c8cc81b07db4d23` until `Awaiting approval` (showing monthly, product, and customer breakdown for `134.00`), approved it, and confirmed `Final status: published` / `Workflow: complete`.

## Reflection

- **Learned:** Durable execution via `WorkflowEntrypoint` saves each named `step.do` result so crashes or redeploys resume cleanly without re-running completed work, while `step.waitForEvent` hibernates at zero CPU until `approve_report` fires the approval event and re-checks D1 roles right before publishing.
- **Hard:** Starting Step 13 on a new Neon project (branched from `production`) hit a `permission denied to alter role` error in `006_rls_and_connector_role.sql` because Neon's owner role cannot alter `NOSUPERUSER`; removing `NOSUPERUSER` from `ALTER ROLE` while keeping `NOBYPASSRLS` verification passed all 12-table RLS checks cleanly.
- **Next on my own:** Read the Cloudflare Workflows Rules of Workflows (`developers.cloudflare.com/workflows/build/rules-of-workflows/`) to see how deterministic replay and retention limits connect to the MCP Tasks extension in Step 14.
