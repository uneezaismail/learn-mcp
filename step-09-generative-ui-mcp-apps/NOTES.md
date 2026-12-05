https://learn-mcp-step-09.uneezaismail.workers.dev/mcp

# Step 09 Notes — Generative UI with MCP Apps

## Deployed Endpoint & Resources

- **Live MCP URL:** `https://learn-mcp-step-09.uneezaismail.workers.dev/mcp`
- **Worker Name:** `learn-mcp-step-09` (`compatibility_date: 2026-12-05`, Node.js compat default-on, `observability.enabled: true`)
- **MCP Runtime & SDKs:** `agents` `0.34.1` (`createMcpHandler` at module level + `AsyncLocalStorage` per-request tenant context), `@modelcontextprotocol/server` `2.4.0`, `@modelcontextprotocol/ext-apps` `^2.0.4`, Zod 4 (`zod/v4`), Node `pg` (`Client` with `error` listener)
- **Cloudflare D1 (Auth):** `learn-mcp-step-09-auth` (`f4669c7c-b15f-4ef7-8ead-fbe8b50ee940`, migrations `0001_better_auth.sql` and `0002_sso.sql` applied)
- **Cloudflare KV:** `TENANT_KV` (`62924ec944584f538ea0c7e8f1a27b6a`)
- **Hyperdrive Configs (caching disabled, `app_connector` role):**
  - `HYPERDRIVE` (shared RLS `neondb`): `bf13ad349c274b288ef3a70faa7943ef`
  - `HYPERDRIVE_ENTERPRISE` (dedicated `stockroom_enterprise`): `937636c890804f249fcb95fb83a7fd1b`

---

## Fixed Screens & MCP Apps Design (Lesson 20.10)

Every interactive Stockroom widget is registered via `registerAppResource` (`mimeType: RESOURCE_MIME_TYPE`, `text/html;profile=mcp-app`) and linked via `registerAppTool` (`_meta.ui.resourceUri`), with plain-text + `structuredContent` fallbacks for non-UI MCP clients:

1. **OrdersTable (`ui://stockroom/orders-table.html` <- `list_orders`)**
   - Displays a searchable, sortable, status-filterable, paginated table of company sales orders with UTF-8 `TextEncoder` CSV export (`app.downloadFile`).
   - Two-way `app.callServerTool`: filtering by status or clicking **Next Page** calls `list_orders`; clicking an order row calls `get_order` to inspect line items inline (`Ask in Chat` calls `app.sendMessage`).
   - Server-side payload budget (`budgetOrdersPayload` in `src/db.ts`) caps serialized payloads at **`32_768` characters (~32 KiB)** and marks `truncated: true` / `hasMore: true` so large accounts never hit host truncation.

2. **SalesChart (`ui://stockroom/sales-chart.html` <- `get_sales_summary`)**
   - Displays KPI summary cards (Total Revenue, Buckets Shown, Top Group) and a responsive SVG bar chart.
   - Two-way `app.callServerTool`: switching tabs (`By Month`, `By Product`, `By Customer`) calls `get_sales_summary` live under the caller's verified `TenantContext`.

3. **OrderForm (`ui://stockroom/order-form.html` <- `open_order_form`)**
   - Pre-populated with the signed-in company's real customers and catalog products (`getOrderFormOptions`, enforced by `assertQueryIncludesOrgFilter` and RLS) plus company `currency` (`PKR` / `USD`).
   - Two-way `app.callServerTool`: multi-line item editor with currency-aware pricing (`PKR` / `USD`), live estimated total, client validation, and submission directly into `create_order` on the server under the verified `TenantContext`.

---

## Portability, Host Theming & CSP Hardening

- **Standard APIs only:** All three widgets use `useApp`, `useHostStyleVariables`, `useHostFonts`, `useDocumentTheme`, and `applyDocumentTheme` from `@modelcontextprotocol/ext-apps/react` (`widgets/shared/useStockroomApp.ts`), plus `safeAreaInsets` padding. Zero `window.openai` calls (`test/index.spec.ts` asserts absence across all bundles).
- **Self-contained bundles:** `scripts/build-widgets.mjs` (`npm run build:widgets`, wired into `predeploy` and `typecheck`) compiles each widget via Vite 8 + `@vitejs/plugin-react` + `vite-plugin-singlefile` into standalone HTML files (`dist/widgets/*.html`) and exports `WIDGET_HTML` in `src/generated/widgets.ts` with zero external CDN requests.
- **No `innerHTML` in widget code:** Customer, product, and order fields are rendered strictly through React JSX escaping.

---

## Auth, Enterprise SSO & Consent Company Switcher (`src/auth.ts`, `src/auth-pages.ts`)

- **Fast Workers CPU password hashing + legacy compatibility:** `hashPasswordFast` / `verifyPasswordFast` use WebCrypto PBKDF2 (`100,000` iterations) with fallback to Better Auth's scrypt verifier so existing accounts sign in seamlessly within Workers CPU limits.
- **Login (`/login`) & Enterprise SSO:** Supports Sign In, Create Account (dynamically toggling `nameInput.required`), and verified-domain OIDC/SAML SSO via `@better-auth/sso` (`0002_sso.sql`), plus `/invitations`.
- **Consent (`/consent`) & JWT claims:** Displays `Signed in as: <email>`, offers one-click **Switch account** (`POST /api/auth/sign-out` + `/logout`), lists companies via `/api/tenant/my-companies`, initializes `session.activeOrganizationId` via `databaseHooks.session.create.before`, and verifies `org_id` membership on every token mint and MCP request.

---

## Verification, CI & Live Endpoints

- **GitHub Actions CI ([.github/workflows/step-09-ci.yml](../.github/workflows/step-09-ci.yml)):** Runs `npm ci`, `npm run typecheck` (`build:widgets` + `widgets/tsconfig.json` + `wrangler types` + `tsc`), and `npm test` with `USE_TEST_EMBEDDER=1`.
- **`npm run typecheck`:** Exited `0` (widgets `orders-table.html` `527.4 KiB`, `sales-chart.html` `524.3 KiB`, `order-form.html` `526.0 KiB`, widgets typecheck, `wrangler types`, TS 7 `tsc`).
- **`npm test` (`vitest run` in Cloudflare `workerd` with `remoteBindings: false` + `npm run eval:retrieval`):**
  - `test/tenancy/isolation.spec.ts`: `7/7` passed (tenant helpers & Hyperdrive routing, no `orgId`/`userId` schema leakage, immediate `403` on removal/demotion in D1, real KV isolation, cross-tenant order/URI refusal & Query Check, cross-tenant policy/product isolation, and cross-tenant `OrdersTable`/`SalesChart`/`OrderForm` + `create_order` callback isolation under RLS).
  - `test/index.spec.ts`: `6/6` passed (`/health` widgets + PRM + auth UIs, SSO D1 resolution, 1024-dim guard, semantic search/policy upsert, `009_pgvector_policies.sql`, `tools/list` `_meta.ui.resourceUri`, `resources/read` `text/html;profile=mcp-app`, 32 KiB `budgetOrdersPayload`, and text fallbacks).
  - `npm run eval:retrieval` (`USE_TEST_EMBEDDER=1`, threshold `0.45`): `10/10` policy hits, `2/2` abstentions, `3/3` product hybrid hits.
- **Live HTTP probes (`https://learn-mcp-step-09.uneezaismail.workers.dev`):**
  - `GET /health`: `200 OK` (`name: "learn-mcp-step-09"`, lists all 3 `ui://stockroom/*.html` widgets).
  - `GET /.well-known/oauth-protected-resource/mcp?_t=123`: `200 OK`.
  - `POST /mcp` (unauth) and `GET /api/auth/sso/providers`: `401`.
  - `GET /login`, `/consent`, `/invitations`: `200 OK`.

---

## Live Client Testing & Submission

- **Claude (`claude.png`, `claude-2.png`, `claude-3.png`):** Verified live in Claude (dark theme) — `OrdersTable` (`list_orders`, `claude.png`), `SalesChart` (`get_sales_summary`, `claude-2.png`), and `OrderForm` (`open_order_form`, `claude-3.png`) render cleanly inline.
- **ChatGPT (`chatgpt.png`, `chatgpt-2.png`, `chatgpt-3.png`):** Shows all 3 MCP App React widgets rendering cleanly in ChatGPT (`OrdersTable` `chatgpt.png`, `SalesChart` `chatgpt-2.png`, `OrderForm` `chatgpt-3.png`).

## Reflection
- **What I learned:** Linking React single-file `ui://` resources (`text/html;profile=mcp-app`) to tools via `_meta.ui.resourceUri` and `@modelcontextprotocol/ext-apps` lets one MCP server render portable tables, charts, and two-way forms across Claude and ChatGPT while keeping strict RLS and text fallbacks behind every widget.
- **What was hard and how I got past it:** Catching subtle bugs when merging UI widgets onto the multi-tenant server—a duplicate `get_sales_summary` registration, `miniflare` needing `USE_TEST_EMBEDDER` in bindings, the `120_000` vs `32_768` KiB payload budget mismatch, and hardcoded `$` signs in `OrderForm` despite company `PKR` currency—by running unified `workerd` JSON-RPC tests instead of relying on internal mocks.
- **What I will learn next on my own:** How Step 10 serves reusable Skills over MCP (both shared and per-company) so models follow consistent domain workflows alongside these widgets.
