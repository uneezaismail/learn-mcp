# Tenancy Architecture & Decision Record (Step 07)

## 1. Isolation Models Compared

| Dimension | Model A: Shared Schema + Forced RLS (Pool) | Model B: Schema per Tenant (Bridge) | Model C: Database / Neon Project per Tenant (Silo) |
| :--- | :--- | :--- | :--- |
| **Isolation Boundary** | Logical (`org_id` + Postgres `ENABLE/FORCE ROW LEVEL SECURITY` + `app_connector` `NOBYPASSRLS`) | Namespace (`tenant_123.orders`, `search_path`) | Physical / separate Neon branch or database + dedicated Hyperdrive config |
| **Cost per Tenant** | Lowest (zero fixed overhead per company) | Low–Medium (catalog bloat at thousands of schemas) | Higher (dedicated connection pool & branch management) |
| **Migrations** | Single migration run across shared DB | Must loop over N schemas (risk of drift) | Runs across every tenant DB via `npm run db:migrate` |
| **Noisy Neighbours** | Shared compute/IO (mitigated by pagination & per-tenant limits) | Shared compute/IO | Isolated compute and storage per enterprise tenant |
| **Backups & Compliance** | DB-wide point-in-time restore | DB-wide point-in-time restore | Independent backup, restore, and compliance boundary per tenant |

## 2. Decision for Stockroom

Stockroom uses a **hybrid two-tier model**:
- **`shared` tier (default):** Distributors and retailers share one Neon Postgres database (`step-07` branch) behind `HYPERDRIVE` (`app_connector` role, query caching OFF) with **Forced RLS** (`NULLIF(current_setting('app.tenant_id', true), '')`) and transaction-local `set_config('app.tenant_id', $1, true)`.
- **`enterprise` tier:** Large retailers requiring physical database isolation get their own Neon database (`step-07-enterprise`) behind `HYPERDRIVE_ENTERPRISE`, running the exact same numbered migrations (`db/migrations/001..008`).

MCP tools never inspect or branch on tier directly; `forTenant(env, tenantCtx, fn)` routes transparently via `getTenantDbConfig(env, tenantCtx.tier)`.

## 3. Where Tenant Context Flows

Every request resolves `TenantContext` (`{ orgId, userId, email, name, role, tier }`) once in `resolveTenantContext(...)` from the verified OAuth token + live D1 membership check (`member` + `organization` metadata):
- **Tools (`list_orders`, `get_order`, `get_sales_summary`, `create_order`, `describe_schema`, `answer_business_question`, `compare_designs`, `list_my_companies`, `get_company_settings`, `update_company_settings`, `invite_member`, `remove_member`, `list_company_members`):** No tool accepts `org_id` or `user_id` as input.
- **Resources & Prompts (`order://{id}`, `sales_briefing`):** Listing and reading run inside `forTenant(...)`, throwing `ResourceNotFoundError` identically whether an order is missing or belongs to another company.
- **Workers KV (`TENANT_KV`):** All settings cache keys are built with `tenantKey(ctx, "settings")` → `org:<orgId>:settings`.
- **Future Durable Objects, Queues, Workflows, Tasks & Events:** Prepared with `tenantObjectName(ctx)` (`org:<orgId>:user:<userId>` / `org:<orgId>`) and `TenantEnvelope` (`{ orgId, userId, requestId }`).

## 4. Invitation Acceptance & Multi-Company Switching Limits

- **Invitations (no outbound email):** Because this Worker sends no email, `invite_member` writes a pending row into D1 (`invitation`), and `/invitations` only permits acceptance by a signed-in user whose **verified email** (`user.emailVerified`) matches the invitation email. Unverified users receive `403 Forbidden`.
- **Company switching:** A token speaks for one company for its lifetime (`org_id` chosen on `/consent` when connecting via OAuth). No tool switches companies; `list_my_companies` instructs multi-company users to disconnect/reconnect and select the target workspace on `/consent`.

## 5. Cross-Tenant Verification Results (`test/tenancy/isolation.spec.ts`)

All `7/7` tests (`5` in `test/tenancy/isolation.spec.ts` + `2` in `test/index.spec.ts`) pass inside the real Cloudflare `workerd` runtime with real D1 and `TENANT_KV`:
- **Tool schema guard:** Automated inspection of `tools/list` confirms zero tools accept `orgId`, `org_id`, `userId`, or `user_id`.
- **Removed member / unowned company:** Verified `resolveTenantContext` immediately rejects with `403` on the next call.
- **Demoted admin (`member` role):** Verified `update_company_settings`, `invite_member`, `remove_member`, and `list_company_members` immediately return `Forbidden (403)`.
- **Guessed order ID / `order://{id}` URI:** Returns identical `"Not found"` / `ResourceNotFoundError` across companies.
- **Planted missing `WHERE` query:** Verified RLS still hides Company B's orders, and `assertQueryIncludesOrgFilter` (Query Check) catches the missing `org_id` predicate.
- **KV cache isolation (`TENANT_KV`):** `updateCompanySettings` deletes only `org:<callerOrgId>:settings`, leaving other tenants' cached settings untouched.
