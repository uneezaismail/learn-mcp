https://learn-mcp-step-12.uneezaismail56.workers.dev/mcp

# Step 12 — Background Work with Queues

## Deployment Summary

- **Worker:** `learn-mcp-step-12` (Version ID `6ba00841-06d4-46e5-b6a1-6491ce7cd05e`, deployed to second Cloudflare account `b144d74cb03b9fada4a27f2d45a06f2f` so Steps 01–11 stay live and untouched on account `d79692231fe7ad8c110608bfe8fdd71c`)
- **Live MCP URL:** `https://learn-mcp-step-12.uneezaismail56.workers.dev/mcp`
- **Compatibility Date:** `2026-12-06` (UTC)
- **Queues (`wrangler.jsonc`):**
  - Producer & Consumer (`ORDER_IMPORTS_QUEUE`): `learn-mcp-step-12-order-imports` (`max_batch_size: 10`, `max_batch_timeout: 5s`, `max_retries: 3`, `dead_letter_queue: "learn-mcp-step-12-order-imports-dlq"`)
  - Dead-Letter Queue Consumer: `learn-mcp-step-12-order-imports-dlq` (`max_batch_size: 10`, `max_batch_timeout: 5s`, `max_retries: 1`)
  - Step number in queue names prevents later steps from consuming Step 12's messages.
- **Durable Object Binding:** `USER_STATE` → class `UserState` (SQLite migration `v1`)
- **D1 Auth Database:** `learn-mcp-step-12-auth` (`426be514-aaeb-431b-897a-564bffc1b06b`, remote `0001_better_auth.sql` & `0002_sso.sql` applied)
- **Workers KV (`TENANT_KV`):** `learn-mcp-step-12-TENANT_KV` (`50845d6ec8a242ad869f445e554df3fc`)
- **Neon Branch:** `step-12` (branched from `step-11`), with migration `db/migrations/012_bulk_imports.sql` applied to both `neondb` and `stockroom_enterprise`
- **Hyperdrive Configs (`--caching-disabled=true`):**
  - `HYPERDRIVE` (`learn-mcp-step-12-shared`): `7bc3b491bf3e47a8a91f7a75f1b43526`
  - `HYPERDRIVE_ENTERPRISE` (`learn-mcp-step-12-enterprise`): `efef5b27432c4c2caaa79b95cd0c0d74`
- **Worker Secrets:** Only `BETTER_AUTH_SECRET`

---

## Queues Architecture (`bulk_import_orders` + `get_import_status`)

### 1. Producer, Batching & Tenant Envelope
- `bulk_import_orders` enforces the `20/min` `UserState` write rate limit, validates CSV size (`<= 100,000` chars, `<= 500` rows) and required headers (`customer_id,order_date,product_id,quantity`), creates a job row in `public.imports` under Forced RLS, chunks rows into batches of **50**, wraps each batch in `createTenantEnvelope(tenantCtx, importId)` (`orgId`, `userId`, `requestId` from the verified token/D1—never from CSV columns), sends them to `learn-mcp-step-12-order-imports`, and returns `importId` immediately.
- **File Uploads Note:** Today the CSV travels inline in the tool argument, so the `100 KB / 500-row` cap protects model context windows. Once MCP clients support the experimental File Uploads extension (`io.modelcontextprotocol/file-uploads`), `bulk_import_orders` can switch to returning a pre-signed Cloudflare R2 upload URL scoped under an `org:<orgId>:` key so CSV bytes stream directly from client to object storage before queuing the R2 key.

### 2. Authority at Run Time & Error Classification (Consumer + DLQ)
- Before writing any queued batch, `processOrderImportBatchMessage()` re-queries D1 via `resolveTenantContext(env, envelope.userId, envelope.orgId)` and checks `ALLOWED_IMPORT_ROLES` (`owner`, `admin`, `member`). If the user was removed or lost permission mid-import, remaining rows are marked `refused`, `imports.status` becomes `'refused'` with the reason, `0` orders are written, and `msg.ack()` ends retries immediately.
- **Retry vs. Ack:**
  - *Permanent data errors* (bad calendar date like `2026-02-30`, non-positive quantity, missing `customer_id`/`product_id`, or auth refusal): recorded in `public.import_row_results` with a clear error reason and **`ack()`'d** immediately—retrying malformed rows wastes queue attempts.
  - *Transient errors* (Neon/Hyperdrive outage, connection drop): thrown to the batch handler so **`msg.retry()`** triggers exponential backoff (up to `max_retries: 3`).
- **DLQ Consumer:** Messages exhausting retries land in `learn-mcp-step-12-order-imports-dlq`, whose consumer (`handleOrderImportDlqBatch`) marks remaining rows `'failed'` (`"Moved to dead-letter queue after exhausting delivery retries."`), updates `imports.status`, and `ack()`s so imports always terminate cleanly instead of hanging.

### 3. At-Least-Once Idempotency & Status Reporting
- Every valid row inserts into `public.orders` with deterministic `import_row_key = "${importId}:${rowNo}"` (`UNIQUE (org_id, import_row_key)`) and logs `(org_id, import_id, row_no)` in `public.import_row_results` (`PRIMARY KEY (org_id, import_id, row_no)`). `refreshImportSummary` recomputes `done_rows` and `failed_rows` directly from `import_row_results` so duplicate deliveries change nothing.
- `get_import_status` queries `public.imports` scoped strictly by `org_id = $1 AND import_id = $2 AND started_by_user_id = $3` and summarizes up to 20 failure reasons per call.

---

## Verification Evidence

- **`npm run db:migrate` & `npm run db:verify-rls`:** Migration `012_bulk_imports.sql` applied on `shared (step-12)` & `enterprise (step-12-enterprise)`; all **11 RLS tables** (`categories`, `customers`, `products`, `orders`, `order_items`, `company_settings`, `company_playbooks`, `policy_documents`, `policy_passages`, `imports`, `import_row_results`) passed fail-closed & attacker checks as `app_connector` (`NOBYPASSRLS`).
- **`npm run typecheck`:** `build:skills`, `build:widgets`, `tsc -p widgets/tsconfig.json`, `wrangler types`, and `tsc` **passed** (`0` errors).
- **`npm test` (`workerd` Vitest + retrieval eval):**
  - `test/tenancy/isolation.spec.ts`: **10/10 passed** (including mid-import D1 member removal & role demotion to `'readonly'` stopping remaining batches as `'refused'`, `403` on direct `bulk_import_orders` by `'readonly'`, cross-company envelope spoofing refusal, and `get_import_status` company scoping)
  - `test/index.spec.ts`: **9/9 passed** (including 55-row 50+5 batching, mixed valid + bad CSV row error reporting, at-least-once duplicate batch redelivery keeping order counts identical, transient DB error `retry()`, DLQ consumer completion, and `012_bulk_imports.sql` checks)
  - `eval:retrieval` (`USE_TEST_EMBEDDER=1`): **10/10** top-3 hits, **2/2** correct abstentions, **3/3** product hybrid hits.

---

## Live Client Testing

- **Claude (`claude.png`):** Verified live on `https://learn-mcp-step-12.uneezaismail56.workers.dev/mcp` — queued 5-row mixed CSV (`imp_6ca6432c4cd948a1`), finished with `status: completed_with_errors` (`2` done: `cust_kf`/`prod_rice`, `cust_lm`/`prod_oil`; `3` failed: `cust_missing`, invalid date `2026-02-30`, out-of-range quantity `0`; `0` pending).
- **ChatGPT (`chatgpt.png`, `chatgpt-2.png`, `chatgpt-3.png`):** Verified live on `https://learn-mcp-step-12.uneezaismail56.workers.dev/mcp` — queued 6-row mixed CSV (`imp_04aa69e167064815`), finished `2/6` (`ORD-064815-R1` Karachi Foods `$84.00`, `ORD-064815-R2` Lahore Mart `$50.00` confirmed in `list_orders` Company Orders widget) with 4 exact backend row failures (`2026-02-30`, `cust_unknown`, `0`, `prod_invalid`).

## Reflection

- **What I learned:** Splitting slow bulk CSV imports onto Cloudflare Queues with a `TenantEnvelope`, idempotent `(org_id, import_id, row_no)` + `import_row_key` writes, D1 authority re-checks before each batch, and a dead-letter queue consumer prevents tool timeouts while keeping at-least-once delivery safe and tenant-isolated.
- **What was hard and how I got past it:** Hitting Cloudflare Free limits meant provisioning Step 12 cleanly on a second Cloudflare account (`uneezaismail56.workers.dev`) and updating `BETTER_AUTH_URL` after the first deploy revealed the new subdomain, while handling both permanent bad rows (`ack` + log reason) and exhausted transient batches (DLQ consumer) ensured imports never stay stuck in `processing`.
- **What I will learn next on my own:** How multi-step durable jobs with waits and step retries work in the Cloudflare Workflows documentation before starting Step 13 (`step-13-cloudflare-workflows`).
