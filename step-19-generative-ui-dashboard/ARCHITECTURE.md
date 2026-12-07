# Architecture & Boundary Rules — Step 19 (`learn-mcp-step-19`)

Because coding agents generate most changes across the server, these structural boundaries are enforced automatically on every change by `scripts/check-architecture.sh` and CI/CD (`.github/workflows/step-19-ci-cd.yml`).

> **Governance Rule:** Never modify a rule in `ARCHITECTURE.md` and the code that rule governs in the same commit. Rule updates require their own standalone review.

---

## Boundary Rules (Decided & Enforced)

### Rule 1 — Single Database & Tenant Transaction Entry Point (`src/db.ts`)
- **Allowed:** Only `src/db.ts` may import `"pg"` (`Client`), open Postgres transactions (`BEGIN` / `COMMIT` / `ROLLBACK`), or execute `SELECT set_config('app.tenant_id', $1, true)`.
- **Forbidden:** Tools (`src/index.ts`), workflows (`src/workflows.ts`), queue handlers (`src/imports.ts`, `src/events.ts`), tasks (`src/tasks.ts`), skills (`src/skills.ts`), observability (`src/observability.ts`), and widgets (`widgets/`) must never import `"pg"` or open connections directly. Every query runs through `forTenant(...)`.

### Rule 2 — Single Source of Truth for KV Keys & Durable Object Names (`src/tenant.ts`)
- **Allowed:** Only `src/tenant.ts` may construct `"org:..."` tenant-prefixed Workers KV keys (`tenantKey`) or Durable Object names (`tenantObjectName`).
- **Forbidden:** Other modules (including `src/db.ts` and `src/user-state.ts`) must never concatenate raw `"org:"` key or object-name prefixes manually.

### Rule 3 — Scoped Environment Secret Access & Zero Hardcoded Secrets
- **Allowed:** Direct reads of `env.BETTER_AUTH_SECRET`, `env.REQUEST_STATE_SECRET`, `env.DATABASE_URL`, and `env.ENTERPRISE_DATABASE_URL` are restricted to core auth/security/tenant/background runtime modules (`src/auth.ts`, `src/security.ts`, `src/tenant.ts`, `src/db.ts`, `src/events.ts`, `src/tasks.ts`, `src/workflows.ts`). Tool handlers in `src/index.ts` obtain signing keys and redaction lists strictly through `getSigningSecret`, `getAuthSecret`, and `getSecretsToScrub` in `src/security.ts`.
- **Forbidden:** `src/index.ts` handlers, `src/observability.ts`, `src/user-state.ts`, `src/skills.ts`, `src/imports.ts`, `src/embeddings.ts`, and `widgets/` must never read secrets from `env`. No module in `src/` or `widgets/` may contain hardcoded secret or Neon credential literals (`npg_`, `sk_live_`, `sk_test_`, dev webhook secret strings).

### Rule 4 — Folder Import Isolation & Tool Input Schema Discipline
- **Widget Sandbox Isolation (`widgets/`):** React UI widgets under `widgets/` may import only browser-safe UI/MCP App dependencies (`react`, `@modelcontextprotocol/ext-apps`). They must never import from `src/`, `node:*`, `"pg"`, `"cloudflare:*"`, or `"better-auth"`.
- **Server / Client-Extension Boundaries (`src/`):** Server modules in `src/` must never import raw `.tsx` files from `widgets/` directly (widgets are served exclusively from compiled `src/generated/widgets.ts`), must never use the deprecated `McpAgent` class, and must never emit client-specific `window.openai` calls.
- **No Caller-Supplied Tenant Fields (`inputSchema`):** No MCP tool `inputSchema` in `src/` may expose `orgId`, `org_id`, `userId`, or `user_id` parameters; active company and user identity always resolve from verified D1 auth context.
