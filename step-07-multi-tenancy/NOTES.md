https://learn-mcp-step-07.uneezaismail.workers.dev/mcp

# Step 07: Multi-Tenant MCP Servers and Databases — Notes

- **Live MCP URL:** `https://learn-mcp-step-07.uneezaismail.workers.dev/mcp`
- **Health Check URL:** `https://learn-mcp-step-07.uneezaismail.workers.dev/health`
- **Worker Name:** `learn-mcp-step-07` (`compatibility_date: 2026-12-05`, no `nodejs_compat` flag, TypeScript 7 `noEmit`)
- **Shared Neon Branch:** `step-07` -> Hyperdrive `7127271ff38840b8a35714c03173c570` (`HYPERDRIVE`, caching OFF, `app_connector`)
- **Enterprise Neon Branch:** `step-07-enterprise` -> Hyperdrive `80dc83204cc3479b9da3bfdd899620ad` (`HYPERDRIVE_ENTERPRISE`, caching OFF, `app_connector`)
- **Dedicated KV Namespace (`TENANT_KV`):** `1f9bc2ed994c405597aa229413ab8729` (`learn-mcp-step-07-TENANT_KV`, storing `org:<orgId>:settings`)
- **Auth Database (D1):** `learn-mcp-step-07-auth` (`7d34bd32-7caf-424c-bbd2-ca03ab159aee`)

## Multi-Tenant Architecture Summary

See [`TENANCY.md`](./TENANCY.md) for the isolation-model comparison, Stockroom's hybrid decision, invitation limits, and cross-tenant verification matrix.

1. **One Tenant Context per Request (`src/tenant.ts`, `src/auth.ts`):**
   - `resolveTenantContext` extracts `orgId` solely from the verified OAuth token (or `activeOrganizationId` chosen during `/consent` login) and re-checks `member` and `organization` (`tier`) in D1 on every request.
   - Helpers exported for Steps 8–21: `tenantKey(ctx, ...parts)`, `tenantObjectName(ctx, scope)`, and `TenantEnvelope` (`{ orgId, userId, requestId }`).

2. **Hybrid Database Routing (`pg` + Hyperdrive + Forced RLS):**
   - `forTenant(env, tenantCtx, fn)` routes `shared` tenants through `HYPERDRIVE` (`step-07` with Forced RLS) and `enterprise` tenants through `HYPERDRIVE_ENTERPRISE` (`step-07-enterprise`) using `node-postgres` (`pg.Client` with `client.on("error", ...)`).
   - `npm run db:migrate` applies `db/migrations/001..008` in order across both shared and enterprise databases.

3. **Settings, Lifecycle, Resources & Enterprise SSO:**
   - Added `get_order` + `order://{id}` resource template + `sales_briefing` prompt, `list_my_companies`, `get_company_settings` / `update_company_settings` (KV cached under `org:<orgId>:settings`), `invite_member`, `remove_member`, `list_company_members`, `/consent` multi-company picker, `/logout`, and `/invitations` verified-email accept page.
   - **Per-Company SSO vs. Step 04 SSO & Two-Company Users:** Step 04 added `@better-auth/sso` (`0002_sso.sql`) with personal company fallback; here in Step 07 each company's verified OIDC/SAML provider links directly to its `organizationId` so staff provision into that exact organization as `member`. When a user belongs to two companies, the MCP OAuth token binds only the single `org_id` picked on `/consent` (`activeOrganizationId`), and `list_my_companies` explains that reconnecting is required to work in the other company.

## How to Run, Migrate, Test & Deploy

```bash
cd step-07-multi-tenancy
npm install
cp .dev.vars.example .dev.vars   # fill BETTER_AUTH_SECRET + DB strings locally (never commit)
npm run typecheck                 # wrangler types && tsc (TypeScript 7, noEmit)
npm test                          # Vitest + workerd (7/7 tests: test/index.spec.ts + test/tenancy/isolation.spec.ts)
npm run db:migrate                # Applies db/migrations/001..008 across shared and enterprise Neon DBs
npm run db:verify-rls             # Verifies NOBYPASSRLS, FORCE RLS, and fail-closed NULLIF across tenants
npm run deploy                    # Deploys Worker to https://learn-mcp-step-07.uneezaismail.workers.dev/mcp
```

## Testing in Claude and ChatGPT

- **Claude (`claude.png`, Company 1 `org_7c3fc369f92f4a4b`):** Connected `learn-mcp-step-07`, verified `list_my_companies` (`shared` tier, `admin`), updated company settings (`USD`, month `1`, `2500`), created `ORD-MX29O3J5-EUZP`, and confirmed `get_order` refuses `ORD-OTHER-999` with `"Not found"`.
- **ChatGPT (`chatgpt.png`, `chatgpt-2.png`, Company 2 `org_1563d21596ab449d`):** Connected `learn-mcp-step-07` as a second user in a different company, confirmed Company 2 sees only its own settings (`PKR`, month `7`, `1,000`) and orders (`ORD-1012`, `ORD-1011`), while requesting Company 1's `ORD-MX29O3J5-EUZP` returns `"Not found: order 'ORD-MX29O3J5-EUZP' does not exist."`

## Reflection

- **What I learned:** How to resolve one verified `TenantContext` (`orgId`, `userId`, `role`, `tier`) per request, route shared-RLS and dedicated enterprise Neon databases behind Hyperdrive, scope KV keys and background envelopes by `orgId`, and catch cross-tenant bugs with a `test/tenancy/` isolation suite.
- **What was hard and how I got past it:** Fixing the copied KV namespace ID so Step 07 uses its own `TENANT_KV`, moving the isolation suite into `test/tenancy/` on real `workerd` without mocks, and enforcing verified-email invitation acceptance cleanly.
- **What I will learn next on my own:** How to add semantic search over documents using `pgvector` and Workers AI `bge-m3` embeddings in Step 08.
