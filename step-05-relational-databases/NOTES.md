https://learn-mcp-step-05.uneezaismail.workers.dev/mcp

# Step 05: Relational Databases and Normal Forms with Neon — Notes

- **Live MCP URL:** `https://learn-mcp-step-05.uneezaismail.workers.dev/mcp`
- **Health Check URL:** `https://learn-mcp-step-05.uneezaismail.workers.dev/health`
- **Worker Name:** `learn-mcp-step-05` (`compatibility_date: 2026-12-05`, no `nodejs_compat` flag, TypeScript 7 `noEmit`)
- **Neon Branch:** `learn-mcp-step-05`
- **Auth Database (D1):** `learn-mcp-step-05-auth` (`f4e8dcb5-7d05-46a8-a59a-9cd562757cac`)

## Architecture Overview

- **Auth stays in Cloudflare D1:** Better Auth (OAuth 2.1 + `@better-auth/cimd` + `organization()` + `@better-auth/sso` for OIDC/SAML) runs on D1 (`migrations/0001_better_auth.sql` + `0002_sso.sql`), and `resolveTenantContext` verifies current company membership on every `/mcp` call.
- **KV notes replaced by Neon Postgres (`pg`):** Business data moves out of Workers KV into Neon Postgres connected via `node-postgres` (`pg.Client`, with `client.on("error", ...)` listener and short-lived connection lifetime per request via `withNeonRunner` in `src/db.ts`).
- **Module-level MCP SDK v2 Server:** `createMcpHandler` (`agents/mcp/server` + `@modelcontextprotocol/server`) runs once at module level with `AsyncLocalStorage`, Zod 4 (`z.object(...)`) schemas, and `readOnlyHint: true` tool annotations.
- **Fixed Parameterized SQL:** All three read-only MCP tools (`describe_schema`, `answer_business_question`, `compare_designs`) execute fixed, parameterized queries scoped strictly to `org_id = $1` from the verified token. The model never writes or passes SQL.

## Normalization Walkthrough (1NF -> 2NF -> 3NF)

### Starting Point: `staging.flat_sales` (Anomalies)
The raw spreadsheet (`db/migrations/001_staging_flat_sales.sql`) packs orders, customers, products, and categories into one flat table, causing:
- **Update Anomaly:** `Karachi Foods` appears with `customer_city = 'Karachi'` on most rows, but `'Lahore'` on `ORD-1007`. Updating a customer's city in one row leaves stale or contradictory cities elsewhere.
- **Insert Anomaly:** Cannot register a new product or category without creating a fake order.
- **Delete Anomaly:** Deleting `ORD-1010` erases the only record of `Frozen Paratha 10pk` and its price.

### 1. First Normal Form (1NF) — `db/migrations/002_normalize_1nf.sql`
- **Rule:** Every cell holds a single atomic value; no repeating groups or comma-separated lists.
- **Broken by:** `staging.flat_sales.products_text` contained `'Basmati Rice 5kg, Green Tea 500g'` in a single cell (`ORD-1003`, `ORD-1012`).
- **Fix:** Split into atomic line items in `staging.sales_1nf` keyed by `(org_id, order_id, line_no)`.

### 2. Second Normal Form (2NF) — `db/migrations/003_normalize_2nf.sql`
- **Rule:** Every non-key column must depend on the *whole* composite primary key `(org_id, order_id, line_no)`, not just part of it.
- **Broken by:** `order_date`, `status`, `customer_name`, `customer_email`, and `customer_city` depend only on `(org_id, order_id)`, not on `line_no`.
- **Fix:** Split into `staging.orders_2nf (org_id, order_id, ...)` and `staging.order_items_2nf (org_id, order_id, line_no, ...)`.

### 3. Third Normal Form (3NF) — `db/migrations/004_normalize_3nf.sql`
- **Rule:** No non-key column depends on another non-key column (no transitive dependencies).
- **Broken by:**
  - `customer_name`, `customer_email`, `customer_city` depend on the customer, not on `order_id`.
  - `category_name` depends on the category, not on the product.
- **Fix:** Separate into 5 tables in `public`: `categories`, `customers`, `products`, `orders`, and `order_items`.
- **Deliberate Copy (`order_items.unit_price`):** Kept on `order_items` on purpose alongside `products.catalog_price` so raising a product's catalog price (for example, `Basmati Rice 5kg` from `18.50` to `21.00`) never alters historical invoice totals.
- **Tenant Keys:** Every primary key and every foreign key starts with `org_id`, preventing any cross-company row reference at the database constraint level.

## Entity-Relationship Diagram

```mermaid
erDiagram
    categories {
        text org_id PK
        text category_id PK
        text name UK
    }
    customers {
        text org_id PK
        text customer_id PK
        text name
        text email UK
        text city
    }
    products {
        text org_id PK
        text product_id PK
        text category_id FK
        text name UK
        numeric catalog_price
    }
    orders {
        text org_id PK
        text order_id PK
        text customer_id FK
        date order_date
        text status
    }
    order_items {
        text org_id PK
        text order_id PK,FK
        int line_no PK
        text product_id FK
        int quantity
        numeric unit_price
    }

    categories ||--o{ products : "categorizes"
    customers ||--o{ orders : "places"
    orders ||--|{ order_items : "contains"
    products ||--o{ order_items : "ordered_in"
```

## How to Run, Migrate, Test & Deploy

```bash
cd step-05-relational-databases
npm install
cp .dev.vars.example .dev.vars   # set BETTER_AUTH_SECRET and DATABASE_URL locally (never commit .dev.vars)
npm run typecheck                 # wrangler types && tsc (TypeScript 7, noEmit)
npm test                          # Vitest + @cloudflare/vitest-plugin (6/6 tests in workerd + D1)
npm run db:migrate                # Applies db/migrations/*.sql in order via pg
npm run db:seed                   # Copies demo sales data into your signed-in company
npm run deploy                    # Deploys Worker to https://learn-mcp-step-05.uneezaismail.workers.dev/mcp
```

## Testing in Claude and ChatGPT

- **Claude (`claude.png`, `claude-2.png`):** Connected `learn-mcp-step-05` via OAuth 2.1 + CIMD and verified `describe_schema`, `answer_business_question` (`best_customers`), and `compare_designs` (`Karachi Foods` city anomaly between `staging.flat_sales` and `public.customers`).
- **ChatGPT (`chatgpt.png`):** Connected `learn-mcp-step-05` as a custom MCP server with OAuth and verified `describe_schema` and `answer_business_question` (`top_products`).

## Reflection

- **What I learned:** How to take a messy flat sales table through 1NF, 2NF, and 3NF in Neon Postgres with `org_id` in every primary and foreign key, and why `order_items.unit_price` is kept on purpose.
- **What was hard and how I got past it:** Upgrading the server from `@neondatabase/serverless`, Zod 3, and mocked tests to `node-postgres` (`pg`), MCP SDK v2, and real `workerd` + D1 tests.
- **What I will learn next on my own:** How to use Cloudflare Hyperdrive and Postgres Row-Level Security (RLS) for production writes in Step 06.
