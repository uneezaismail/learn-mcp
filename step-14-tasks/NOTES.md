https://learn-mcp-step-14.uneezaismail56.workers.dev/mcp

# Step 14 — Long-Running Work with Tasks

## Deployment Summary

- **Worker:** `learn-mcp-step-14` (Version ID `b4a76dae-239f-49fa-b993-70bcc43548b4`, Cloudflare account `b144d74cb03b9fada4a27f2d45a06f2f`)
- **Live MCP URL:** `https://learn-mcp-step-14.uneezaismail56.workers.dev/mcp`
- **Compatibility Date:** `2026-12-06` (UTC)
- **MCP Tasks Extension (`io.modelcontextprotocol/tasks`):**
  - Handlers: `tasks/get`, `tasks/update`, `tasks/cancel`, and `tasks/result` (2025-11-25 interop) in `src/tasks.ts`
  - Poll interval: `2000 ms`, TTL: `24 hours` (`86,400,000 ms`)
  - Fallback tools preserved: `start_sales_report`, `get_report_status`, `approve_report`, `confirm_sales_report`, `cancel_sales_report`
- **TaskStatus Widget:** `ui://stockroom/task-status.html` (`widgets/task-status/`)
- **Workflow Binding (`wrangler.jsonc`):** `SALES_REPORT_WORKFLOW` → `learn-mcp-step-14-generate-sales-report` (`GenerateSalesReportWorkflow`)
- **Queues (`wrangler.jsonc`):** `learn-mcp-step-14-order-imports` (DLQ: `learn-mcp-step-14-order-imports-dlq`)
- **Durable Object Binding:** `USER_STATE` → class `UserState` (SQLite migration `v1`)
- **D1 Auth Database:** `learn-mcp-step-14-auth` (`86f0da09-8ec9-40d6-9be6-feb7c6923af3`, remote `0001_better_auth.sql` & `0002_sso.sql` applied)
- **Workers KV (`TENANT_KV`):** `learn-mcp-step-14-TENANT_KV` (`9e9867b05cb748b194e59b1475db93e2`)
- **Neon Branch:** `step-14` (branched from `step-13`), with `014_tasks_progress.sql` applied to both `neondb` and `stockroom_enterprise`
- **Hyperdrive Configs (`--caching-disabled=true`):**
  - `HYPERDRIVE` (`learn-mcp-step-14-shared`): `fb8e447f54a9469796996c6ad8f7bc0c`
  - `HYPERDRIVE_ENTERPRISE` (`learn-mcp-step-14-enterprise`): `853d7943f6a54cccb61d7dfdbaaa381e`
- **Worker Secrets:** Only `BETTER_AUTH_SECRET`

---

## Client Support Matrix Status (2026-12)

- **Extension (`io.modelcontextprotocol/tasks`):** Opt-in Beta extension (per https://modelcontextprotocol.io/extensions/client-matrix and https://modelcontextprotocol.io/extensions/tasks/overview).
- **Claude / Claude Code:** Tasks GA rolled out to Claude / Claude Code Pro, Max, and Ultra plans (Nov 2026) and rolling out to Team/Enterprise; custom MCP connectors without Tasks still work via `generate_sales_report` + `get_report_status` + `confirm_sales_report` + `cancel_sales_report` and render the `TaskStatus` widget (`ui://stockroom/task-status.html`).
- **ChatGPT (custom MCP server):** Emergent / partial extension support — falls back cleanly to `generate_sales_report` / `get_report_status` / `confirm_sales_report` / `cancel_sales_report` and the `TaskStatus` MCP App widget.

---

## Architecture (`src/tasks.ts`, `src/workflows.ts`, `widgets/task-status/`)

1. **Task-to-Workflow Mapping:** Calling `generate_sales_report` creates a `queued` row in `public.reports` (`PRIMARY KEY (org_id, run_id)` under Forced RLS) and launches a Cloudflare Workflow instance (`id: runId`), returning the task handle (`taskId = runId`) right away.
2. **Real Per-Step Progress (`014_tasks_progress.sql`):** Each `step.do` updates `progress_pct` (`5%` queued → `15%` D1 verified → `20%` `input_required` if `> 12` months → `35–75%` reading 100-row pages → `85%` totals → `100%` completed/published).
3. **> 1-Year Confirmation Gate (`input_required` + `tasks/update`):** When `spanMonths > 12`, the Workflow counts matching sales lines, generates an `elicitation/create` form + HMAC-SHA256 sealed `requestState` bound to `(orgId, userId, taskId, nonce, exp)`, transitions to `input_required`, and waits via `step.waitForEvent("wait-for-task-input-update", { type: "task-input-update", timeout: "24 hours" })`.
4. **Authority at Run Time & Cancellation:**
   - Every `tasks/get`, `tasks/cancel`, and `tasks/update` scopes queries through `forTenant` + Forced RLS; cross-company IDs return `"Task '<id>' was not found."` (no existence leak).
   - `tasks/update` verifies the caller matches `startedByUserId`, validates the HMAC `requestState`, and re-checks live D1 membership. If the user was removed while waiting in `input_required`, the task is cancelled (`status: "cancelled"`) and the Workflow instance is terminated instead of continuing.
   - `tasks/cancel` (and `cancel_sales_report`) terminates `SALES_REPORT_WORKFLOW.get(taskId)` and marks `public.reports` `'cancelled'`.
5. **TaskStatus Widget (`ui://stockroom/task-status.html`):** React MCP App widget showing real progress %, lifecycle state badge, auto-poll (`get_report_status`), `Confirm & Run` / `Decline` (`confirm_sales_report`), `Cancel Task` (`cancel_sales_report`), and KPI + Top Products / Top Customers tables upon completion.

---

## Verification Evidence

- **`npm run db:migrate` & `npm run db:verify-rls`:** `014_tasks_progress.sql` applied on `shared (step-14)` & `enterprise (step-14-enterprise)`; all **12 RLS tables** passed fail-closed & attacker checks as `app_connector` (`NOBYPASSRLS`).
- **`npm run typecheck`:** `build:skills`, `build:widgets` (4 React widgets including `task-status.html` at `527.2 KiB`), `tsc -p widgets/tsconfig.json`, `wrangler types`, and `tsc` **passed** (`0` errors).
- **`npm test` (`workerd` Vitest + retrieval eval):**
  - `test/tenancy/isolation.spec.ts`: **11/11 passed** (including `tasks/get` and `tasks/cancel` cross-company refusal without existence leak, same-company user mismatch refusal on `tasks/update`, and removing starter user in D1 while task waits in `input_required` cancelling instead of continuing)
  - `test/index.spec.ts`: **10/10 passed** (including `generate_sales_report` → `tasks/get` progress & completed report summary, 18-month `input_required` + `requestState` + `tasks/update` resume, `tasks/cancel` calling `WorkflowInstance.terminate()`, `TaskStatus` HTML resource check, and `014_tasks_progress.sql` schema assertions)
  - `eval:retrieval` (`USE_TEST_EMBEDDER=1`): **10/10** top-3 hits, **2/2** correct abstentions, **3/3** product hybrid hits.
- **Live HTTP Endpoint Probes:** `/health` (`200`), PRM (`200`), OAuth AS (`200`), `/login` (`200`), `/consent` (`200`), `/invitations` (`200`), unauthenticated `POST /mcp` (`401`), unauthenticated `GET /api/auth/sso/providers` (`401`).

---

## Live Client Testing

- **Claude (`claude.png`, `claude-2.png`, `claude-3.png`, `claude-4.png`):** Verified live on `https://learn-mcp-step-14.uneezaismail56.workers.dev/mcp` — created 2 orders (`ORD-MXBUYO7W-UZGA`, `ORD-MXBUYPXF-85H9`), ran `generate_sales_report` (`rpt_f12036eaa8d94dcd`, `Completed · 100%`, `134.00` revenue) rendering the interactive dark-mode `TaskStatus` widget, and tested an 18-month report (`rpt_c9077de001c94be3`) pausing in `Input_required · 20%` (`Confirm & Run` / `Decline` / `Cancel Task`) and resuming cleanly to `Completed · 100%`.
- **ChatGPT (`chatgpt.png`, `chatgpt-2.png`, `chatgpt-3.png`):** Verified live on `https://learn-mcp-step-14.uneezaismail56.workers.dev/mcp` — ran 12-month task (`rpt_9538d806db6a41a0`) and 18-month confirmed task (`rpt_1b67944c61f843ce`), rendering the `TaskStatus` widget (`4 Orders`, `12 Units Sold`, `268.00` revenue) and full `5% → 15% → 20% Confirmed → 35% → 85% → 100%` Workflow stage progression.

## Reflection

- **Learned:** Exposing a Cloudflare Workflow through `io.modelcontextprotocol/tasks` gives MCP clients a standard `taskId`, real per-step progress, `tasks/cancel` (which must terminate the underlying Workflow run), and `input_required` via `step.waitForEvent` with an HMAC-sealed `requestState` bound to `(orgId, userId, taskId)`.
- **Hard:** Integrating custom `tasks/*` handlers on `@modelcontextprotocol/server@2.4.0` required adding the 2026-07-28 `Mcp-Name: <taskId>` request header and passing `_meta.taskSupport` inside `registerAppTool` without breaking `ZodObject` overload checks, plus re-checking D1 membership inside `tasks/update` so a user removed during `input_required` cancels immediately.
- **Next on my own:** Read the MCP Events extension documentation and Cloudflare Durable Objects WebSocket/alarm patterns before building Step 15 (`step-15-events`).
