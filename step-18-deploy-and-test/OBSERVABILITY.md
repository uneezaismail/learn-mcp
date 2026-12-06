# Observability Guide — Step 18 (`learn-mcp-step-18` / `learn-mcp-step-18-staging`)

Where to look in Cloudflare when a tool call, background import, Workflow report, or event delivery behaves unexpectedly.

---

## 1. Workers Configuration (`wrangler.jsonc`)

Structured logs and OpenTelemetry distributed traces are enabled in `wrangler.jsonc`:

```jsonc
"observability": {
  "enabled": true,
  "head_sampling_rate": 1,
  "logs": {
    "enabled": true,
    "invocation_logs": true
  },
  "traces": {
    "enabled": true,
    "head_sampling_rate": 1
  }
}
```

---

## 2. Structured Log Schema (`src/observability.ts`)

Every MCP tool call emits one JSON log line from `emitStructuredToolLog(...)`:

```json
{
  "event": "mcp.tool.call",
  "timestamp": "2026-12-06T16:25:00.123Z",
  "tool": "list_orders",
  "orgId": "org_abc123",
  "userId": "usr_xyz789",
  "role": "admin",
  "durationMs": 48,
  "outcome": "allowed"
}
```

- **Indexed fields:** `event`, `tool`, `orgId`, `userId`, `role`, `durationMs`, `outcome`, `errorType`.
- **What is NEVER logged:** Bearer tokens, `BETTER_AUTH_SECRET`, `REQUEST_STATE_SECRET`, Neon URLs, customer emails, customer names, or raw tool arguments. Error labels are bucketed by `classifyErrorType` (`insufficient_scope`, `forbidden_403`, `rate_limit_exceeded`, `confirmation_required`, `not_found`, `validation_error`, `database_error`, `tool_error`).

---

## 3. Custom Distributed Trace Spans (`tracing.enterSpan`)

Cloudflare automatically instruments HTTP requests, D1 queries, Workers KV lookups, Queues, Workflows, and Durable Object RPCs. Custom spans in `src/observability.ts` nest inside those traces so you can measure exact latency inside business layers:

| Span Name | File | Attributes Recorded | What It Diagnoses |
| --- | --- | --- | --- |
| `mcp.tool.<toolName>` | `src/index.ts` | `mcp.tool`, `tenant.org_id`, `tenant.user_id`, `tenant.role` | Total time inside an MCP tool handler (scope check + rate limit + DB/DO/Queue) |
| `neon.forTenant` | `src/db.ts` | `tenant.org_id`, `tenant.tier`, `db.mode` | Hyperdrive connect + `BEGIN` + `set_config` + query + `COMMIT` latency (e.g., sleeping Neon branch or slow query) |
| `queue.order_import_batch` | `src/imports.ts` | `tenant.org_id`, `import.id`, `import.rows` | Bulk CSV batch consumer time + D1 re-check + Postgres row inserts |
| `queue.event_outbox` | `src/events.ts` | `tenant.org_id`, `event.id` | Event fan-out latency, DO deduplication, and webhook HTTP timing |
| `workflow.sales_report` | `src/workflows.ts` | `tenant.org_id`, `workflow.run_id` | Durable Workflow report pagination, `waitForEvent`, and publish latency |

---

## 4. Triage Playbook (Where to Look First)

1. **"A user says a tool failed or was slow"**
   - Cloudflare Dashboard → **Workers & Pages → `learn-mcp-step-18` (or `learn-mcp-step-18-staging`) → Observability → Logs**.
   - Filter by `event = "mcp.tool.call"` AND `orgId = "<company>"` (or `outcome = "error"` / `outcome = "denied"`).
   - Click the trace ID on that log entry to open the **Trace** waterfall: compare `mcp.tool.*` vs `neon.forTenant` duration (if `neon.forTenant` dominates, check Neon branch compute wake-up time or Hyperdrive connectivity).
2. **"User reports missing admin access or unexpected 403"**
   - Filter Logs by `errorType = "insufficient_scope"` (OAuth token scope issue) vs `errorType = "forbidden_403"` (D1 company role check / demotion) or inspect `public.audit_logs` via `get_audit_log`.
3. **"A CSV import or domain event did not complete"**
   - Open **Traces** / **Queues** metrics for `learn-mcp-step-18-order-imports` and `learn-mcp-step-18-events` (or `-staging-*`), filter spans by `queue.order_import_batch` or `queue.event_outbox`, and inspect DLQ metrics (`-dlq`).
4. **Live tail during debugging**
   - Run `npm run tail:staging` (`wrangler tail --env staging --format json`) or `npm run tail:production` (`wrangler tail --env production --format json`) locally (never leave production secrets logged).
