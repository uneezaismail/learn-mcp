https://learn-mcp-step-15.uneezaismail56.workers.dev/mcp

# Step 15 — Events (`io.modelcontextprotocol/events`)

## Deployment Summary

- **Worker:** `learn-mcp-step-15` (Version ID `3e7e51cf-e5dd-412c-add6-5563c40bae5a`, Cloudflare account `b144d74cb03b9fada4a27f2d45a06f2f`)
- **Live MCP URL:** `https://learn-mcp-step-15.uneezaismail56.workers.dev/mcp`
- **SSE Event Stream Endpoint:** `https://learn-mcp-step-15.uneezaismail56.workers.dev/events/stream`
- **Compatibility Date:** `2026-12-06` (UTC)
- **MCP Events Extension (`io.modelcontextprotocol/events`):**
  - Handlers in `src/events.ts`: `events/list`, `events/subscribe`, `events/unsubscribe`, `events/poll`, `events/stream`
  - Delivery modes supported: `poll` (`events/poll` + cursor), `push` (`events/stream` + authenticated `GET /events/stream` SSE), and `webhook` (HMAC-SHA256 signed HTTPS `POST` with SSRF/redirect guards)
  - Domain events emitted: `order.created`, `sales.threshold_reached`
  - Fallback & reactive tools: `list_recent_events`, `subscribe_events`, `unsubscribe_events`, `react_to_event`
- **Cloudflare Queues (`wrangler.jsonc`):**
  - `EVENTS_QUEUE` → `learn-mcp-step-15-events` (DLQ: `learn-mcp-step-15-events-dlq`)
  - `ORDER_IMPORTS_QUEUE` → `learn-mcp-step-15-order-imports` (DLQ: `learn-mcp-step-15-order-imports-dlq`)
- **Workflow Binding (`wrangler.jsonc`):** `SALES_REPORT_WORKFLOW` → `learn-mcp-step-15-generate-sales-report` (`GenerateSalesReportWorkflow`)
- **Durable Object Binding:** `USER_STATE` → class `UserState` (SQLite migration `v1`)
- **D1 Auth Database:** `learn-mcp-step-15-auth` (`48672d2a-18d4-40ca-896f-016984471098`, remote `0001_better_auth.sql` & `0002_sso.sql` applied)
- **Workers KV (`TENANT_KV`):** `learn-mcp-step-15-TENANT_KV` (`86b2dda5888949a88e482306559762b6`)
- **Neon Branch:** `step-15` (branched from `step-14`), with `015_event_outbox.sql` applied to both `/neondb` (`shared`) and `/stockroom_enterprise` (`enterprise`)
- **Hyperdrive Configs (`--caching-disabled=true`):**
  - `HYPERDRIVE` (`learn-mcp-step-15-shared`): `48a92da6aa1147359d5985dbc69b5fbe`
  - `HYPERDRIVE_ENTERPRISE` (`learn-mcp-step-15-enterprise`): `6d0c97d59a24429f8e911588f016b3c0`
- **Worker Secrets:** Only `BETTER_AUTH_SECRET`

---

## Client Support Matrix Status (2026-12)

- **Extension (`io.modelcontextprotocol/events`):** Beta extension with three delivery models (`poll`, `push`, `webhook`) documented at `https://modelcontextprotocol.io/extensions/events/overview` and `https://modelcontextprotocol.io/extensions/client-matrix`.
- **Claude / Claude Desktop:** No native `io.modelcontextprotocol/events` push client support yet per the client support matrix; works reliably through the server's `list_recent_events`, `subscribe_events`, `unsubscribe_events`, and `react_to_event` tools alongside the full MCP server (`TaskStatus` widget `ui://stockroom/task-status.html`, Tasks, Workflows, Skills, and sales tools).
- **ChatGPT (custom MCP server):** Webhook-only / emergent extension support per the client support matrix; tested live via custom MCP connector using `update_company_settings`, `create_order`, `list_recent_events`, and `react_to_event` launching the `TaskStatus` widget.

---

## Architecture & Trade-Offs (`src/events.ts`, `src/user-state.ts`, `src/cimd-fetch.ts`)

1. **Transactional Outbox Pattern (`015_event_outbox.sql`):**
   - `createOrderWithOutbox` runs `createOrder`, inserts `order.created` (`eventId`, `orderId`, `orderDate`, `total`, `currency`, `customerId`, `customerName`, `itemCount` — zero personal phone/email/address data), and evaluates cumulative monthly revenue against `company_settings.sales_threshold` **inside the same Postgres transaction**.
   - If the order rolls back, no outbox row is committed; if `EVENTS_QUEUE.send` fails after commit, the row stays `'pending'` in `public.event_outbox` and `recoverPendingOutboxEvents` re-queues it safely so committed events are never lost.
   - `sales.threshold_reached` is guarded both in Postgres (`WHERE event_type = 'sales.threshold_reached'` for that `(org_id, month, threshold)`) and recorded per month inside `UserState` DO (`recordThresholdSent`) so repeated orders in the same month never spam duplicate alerts.
2. **Subscriptions & Threshold State Trade-Off (`UserState` DO + `event_subscribers` vs Company DO):**
   - **Choice made:** Per-user subscriptions, webhook configs, deduplicated `events:processed` keys, and `events:thresholds` live in each user's `UserState` Durable Object (`org:<orgId>:user:<userId>`), paired with a company-scoped `public.event_subscribers` index (`PRIMARY KEY (org_id, user_id)` under Forced RLS) for fan-out.
   - **Trade-off:** Keeping subscriptions inside `UserState` keeps user-scoped state isolated per `(orgId, userId)` without putting every member's private preferences and rate limits into one shared company Durable Object hotspot; the small cost is maintaining `public.event_subscribers` so company-wide events (`sales.threshold_reached`, `order.created`) know which `UserState` DO instances in that company to fan out to. By contrast, a single company-level DO (`org:<orgId>`) makes fan-out a single read, but centralizes all members' subscription state into one object.
3. **At-Least-Once Queue Delivery, Deduplication & Webhook SSRF Guards:**
   - Every Queue message carries a `TenantEnvelope` (`orgId`, `userId`, `requestId`); `processEventOutboxMessage` re-verifies live D1 membership via `resolveTenantContext` for both the event starter and each subscriber before delivering anything (purging removed subscribers from `event_subscribers`).
   - Duplicate Queue deliveries are blocked twice after successful delivery: in `UserState.markEventProcessed` (checked via `hasProcessedEvent` so failed attempts still retry cleanly) and via Postgres `PRIMARY KEY (org_id, event_id, subscription_id)` on `public.event_deliveries`.
   - Webhook URLs reuse `assertPublicHttpsUrl` and `safePublicHttpsFetch` in `src/cimd-fetch.ts`: strict `https:` only, no embedded credentials, private/loopback/CGNAT/link-local/metadata IP ranges rejected, `redirect: "manual"` with `3xx` redirects refused, and payloads signed with HMAC-SHA256 (`X-Stockroom-Signature`).
4. **Events → Tasks & Widgets Flow (`react_to_event` + `list_recent_events`):**
   - `list_recent_events` returns `suggestedFollowUps` linking `sales.threshold_reached` to `generate_sales_report` (`ui://stockroom/task-status.html`) and `order.created` to `list_orders` (`ui://stockroom/orders-table.html`).
   - `react_to_event` takes an `eventId` inside the user's company and either starts a background `generate_sales_report` Workflow task (opening `TaskStatus`) or loads the latest orders.

---

## Verification Evidence

- **`npm run db:migrate` & `npm run db:verify-rls`:** `015_event_outbox.sql` applied on `shared (step-15)` and `enterprise (step-15-enterprise)`; all **15 RLS tables** passed fail-closed & attacker checks as `app_connector` (`NOBYPASSRLS`).
- **`npm run typecheck`:** `build:skills`, `build:widgets`, `tsc -p widgets/tsconfig.json`, `wrangler types`, and `tsc` **passed** (`0` errors).
- **`npm test` (`workerd` Vitest + retrieval eval):**
  - `test/tenancy/isolation.spec.ts`: **12/12 passed** (including cross-tenant `events/subscribe`, `events/poll`, `list_recent_events`, `react_to_event`, webhook isolation, removed-subscriber purge, and runtime D1 member-removal refusal in `processEventOutboxMessage`).
  - `test/index.spec.ts`: **11/11 passed** (including `015_event_outbox.sql` schema check, `events/list`, SSRF + `302` redirect rejection, rollback isolation, monthly `sales.threshold_reached` once-per-month emission, HMAC webhook delivery, transient `503` retry recovery + duplicate delivery deduplication, post-commit Queue recovery, cursor polling, `events/stream`, `list_recent_events`, `react_to_event` → Workflow task, and DLQ handling).
  - `eval:retrieval` (`USE_TEST_EMBEDDER=1`): **10/10** top-3 hits, **2/2** correct abstentions, **3/3** product hybrid hits.
- **Live HTTP Endpoint Probes:** `/health` (`200`), PRM (`200`), OAuth AS (`200`), `/login` (`200`), `/consent` (`200`), `/invitations` (`200`), unauthenticated `POST /mcp` (`401`), unauthenticated `GET /events/stream` (`401`), unauthenticated `GET /api/auth/sso/providers` (`401`).

---

## Live Client Testing

- **Claude (`claude.png`, `claude-2.png`):** Verified live on `https://learn-mcp-step-15.uneezaismail56.workers.dev/mcp` — subscribed (`sub_69579b7e8f554c7b`, `poll`), set `salesThreshold: 100 PKR`, created `ORD-MXBWVI0Q-FIHK` (`84 PKR` → `order.created` `evt_d54823af8cb9407f88`) and `ORD-MXBWVMGR-GUZH` (`50 PKR`, monthly total `134 PKR >= 100` → `order.created` `evt_2b697415c6c648fca8` + `sales.threshold_reached` `evt_441934f64b694cb4bf`), confirmed via `list_recent_events`, and triggered `react_to_event` launching `rpt_05dc2aed3a324f07` (`Completed · 100%` in dark-mode `TaskStatus`).
- **ChatGPT (`chatgpt.png`, `chatgpt-2.png`, `chatgpt-3.png`):** Verified live on `https://learn-mcp-step-15.uneezaismail56.workers.dev/mcp` — updated `salesThreshold: 200 PKR`, placed `ORD-MXBX50SR-G3KE` (`84 PKR`) and `ORD-MXBX5755-UYOI` (`50 PKR`), inspected `list_recent_events` showing delivered `order.created` (`evt_b28b9fe5959c492dae`), `sales.threshold_reached` (`evt_1d361aeedeb84648b5` at `PKR 218`), and queued `evt_109fe7c7f2f24995bd`, and launched `rpt_a83616f449c74ac0` (`Completed · 100%`, `268.00` total revenue) via `react_to_event`.

---

## Project Defence (Milestone 4: Steps 11–15)

- **Defence Video Link:** [ADD_UNLISTED_VIDEO_LINK_HERE]

## Reflection

- **Learned:** Combining the transactional outbox (`public.event_outbox`) inside the same Postgres transaction as `createOrder` with Cloudflare Queues and `UserState` DO deduplication prevents both phantom events from rolled-back orders and lost or duplicated notifications under at-least-once delivery.
- **Hard:** Ensuring `sales.threshold_reached` fires at most once per month per company while keeping SSRF and redirect protections (`redirect: "manual"`, private IP checks) shared with `src/cimd-fetch.ts` required aligning Postgres `payload_json` indexing, DO state, and `app_connector` sequence grants in `015_event_outbox.sql`.
- **Next on my own:** Study the OWASP MCP Top 10 / Step 16 security hardening checklist and audit every Step 15 endpoint, webhook guard, and elicitation confirmation flow before starting Step 16 (`step-16-security-hardening`).
