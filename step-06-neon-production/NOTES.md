https://learn-mcp-step-06.uneezaismail.workers.dev/mcp

# Step 06: Production Data Tools on Neon: Hyperdrive, Writes and Row-Level Security — Notes

- **Live MCP URL:** `https://learn-mcp-step-06.uneezaismail.workers.dev/mcp`
- **Health Check URL:** `https://learn-mcp-step-06.uneezaismail.workers.dev/health`
- **Worker Name:** `learn-mcp-step-06` (`compatibility_date: 2026-12-05`, no `nodejs_compat` flag, TypeScript 7 `noEmit`)
- **Neon Branch:** `step-06` (branched from `learn-mcp-step-05`)
- **Cloudflare Hyperdrive ID:** `4f00cafecbe94980821e22b4b4de1974` (query caching **disabled**, connected via `pg` as least-privilege `app_connector`)
- **Auth Database (D1):** `learn-mcp-step-06-auth` (`0140e08a-3ea2-4b55-91fc-2d10711c26ec`)

## Architecture & Production Safeguards

1. **Cloudflare Hyperdrive & Connection Pooling (Query Caching OFF):**
   - Workers handle short, concurrent requests. Hyperdrive pools connections to Neon using `node-postgres` (`pg.Client` with `client.on("error", ...)` listener) so Neon connection limits and TLS handshake latency stay controlled.
   - **Why Query Caching stays OFF:** Hyperdrive's query cache keys on SQL text and bind parameters without seeing `set_config('app.tenant_id', ...)`. Disabling caching guarantees Company B can never receive Company A's cached query result.

2. **Two Roles (Owner vs. Connector):**
   - `neondb_owner` runs numbered migrations (`db/migrations/*.sql`) and seeds data.
   - `app_connector` (`NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION`) is used by Hyperdrive at runtime and can only run `SELECT, INSERT, UPDATE, DELETE` on business tables — never DDL and never `TRUNCATE`.

3. **Forced Row-Level Security (RLS) & `forTenant`:**
   - Every business table (`categories`, `customers`, `products`, `orders`, `order_items`) and `staging.flat_sales` uses `ENABLE ROW LEVEL SECURITY` + `FORCE ROW LEVEL SECURITY` with policies for all roles:
     `USING (org_id = current_setting('app.tenant_id', true))` and `WITH CHECK (org_id = current_setting('app.tenant_id', true))`.
   - `forTenant(env, orgId, fn)` opens a Postgres transaction (`BEGIN`), executes `set_config('app.tenant_id', $1, true)` (transaction-local only, so pooled connections never retain tenant identity), runs the tool queries, and commits cleanly.

4. **Closing Gaps Outside RLS (Lesson 19.10) & Auth:**
   - `org_id` in every primary key and foreign key.
   - Identical `"Not found"` errors whether a customer or product ID is missing or belongs to another company.
   - `TRUNCATE` revoked from `PUBLIC` and `app_connector`; no `SECURITY DEFINER` functions or non-invoker views exposed; error responses never echo raw database rows.
   - Better Auth (OAuth 2.1 + CIMD + `organization()` + `@better-auth/sso`) stays in D1 (`0001_better_auth.sql` + `0002_sso.sql`), and `createMcpHandler` (`@modelcontextprotocol/server` + `agents/mcp/server`) runs once at module level via `AsyncLocalStorage`.

## Production Tools Built

- **`list_orders`:** Filters (`customerId`, `productId`, `status`, `dateFrom`, `dateTo`) + keyset cursor pagination (`YYYY-MM-DD|order_id`, capped `limit <= 50`).
- **`get_sales_summary`:** Compact revenue aggregates grouped by `month`, `product`, or `customer`.
- **`create_order`:** Zod 4 validated, transactional `INSERT` into `orders` and `order_items`, copying `products.catalog_price` into `order_items.unit_price`.
- Plus `describe_schema`, `answer_business_question`, and `compare_designs`, all executed inside `forTenant`.

## Data Matrix vs. Query Check (Which Check Catches Which Bug)

| Planted Bug | Caught by Data Matrix (with RLS on)? | Caught by Query Check? | Why |
| --- | --- | --- | --- |
| **`WITH CHECK (true)` on RLS policy** | **Yes** | No | Data Matrix attempts a cross-tenant `INSERT` as Company B; `WITH CHECK (true)` lets it succeed instead of rejecting it. |
| **Query runs outside `forTenant` (missing `set_config`)** | **Yes** | No | When `app.tenant_id` is unset, `current_setting('app.tenant_id', true)` is `NULL` and RLS fails closed (0 rows returned). |
| **Tool SQL query omits `WHERE org_id = $1`** | **No** | **Yes** (`assertQueryIncludesOrgFilter`) | Active RLS still hides Company A's rows, so the Data Matrix returns empty results. Only inspecting/testing the queries themselves catches a missing `org_id` filter in application SQL. |

- Local `workerd` tests (`test/index.spec.ts`) verify all 3 planted-bug behaviors, `NOBYPASSRLS` / `FORCE RLS` / `REVOKE TRUNCATE` rules, cursor pagination, and transactional `create_order`.
- `scripts/verify-rls.mjs` verifies the same fail-closed and cross-tenant checks against live Neon Postgres.

## How to Run, Migrate, Test & Deploy

```bash
cd step-06-neon-production
npm install
cp .dev.vars.example .dev.vars   # set local BETTER_AUTH_SECRET, DATABASE_URL, and Hyperdrive local string
npm run typecheck                 # wrangler types && tsc (TypeScript 7, noEmit)
npm test                          # Vitest + @cloudflare/vitest-plugin (5/5 tests in workerd + D1)
npm run db:migrate                # Applies db/migrations/001..006 via pg (as owner)
npm run db:verify-rls             # Verifies NOBYPASSRLS, FORCE RLS, fail-closed, and Data Matrix on Neon
npm run deploy                    # Deploys Worker to https://learn-mcp-step-06.uneezaismail.workers.dev/mcp
```

## Testing in Claude and ChatGPT

- **Claude (`claude.png`):** Connected `learn-mcp-step-06` via OAuth 2.1 + CIMD, verified `list_orders` cursor pagination (`Page 1` + `Page 2` using `nextCursor`), and created a new order (`ORD-MX27ULZ6-LWDT` for `cust_kf` with `prod_oil` at catalog price `25`).
- **ChatGPT (`chatgpt.png`, `chatgpt-2.png`, `chatgpt-3.png`):** Connected `learn-mcp-step-06` as a custom MCP server with OAuth over live Hyperdrive + `pg` + Forced RLS, verified `list_orders` Page 1 and Page 2 via `nextCursor` (`chatgpt.png`), `get_sales_summary` grouped by `"month"` (`chatgpt-2.png`), and transactional `create_order` creating `ORD-MXANLGAY-FL9V` (`cust_kf`, `prod_oil` at unit price `25`) (`chatgpt-3.png`).

## Reflection

- **What I learned:** How Cloudflare Hyperdrive pools Neon Postgres connections without query caching, and why Forced Row-Level Security with `set_config('app.tenant_id', $1, true)` inside `forTenant` enforces tenant boundaries in the database itself.
- **What was hard and how I got past it:** Upgrading Step 06 to MCP SDK v2 and `workerd` tests with a local Hyperdrive binding config, and separating what the Data Matrix catches from what only a query filter check catches.
- **What I will learn next on my own:** How to support shared tables vs dedicated per-tenant Neon databases in Step 07.
