https://learn-mcp-step-16.uneezaismail56.workers.dev/mcp

# Step 16 — Security Hardening for MCP Servers

## Deployment Summary

- **Worker:** `learn-mcp-step-16` (Version ID `523ed469-e2a0-4e57-b35c-c836e71d7896`, Cloudflare account `b144d74cb03b9fada4a27f2d45a06f2f`)
- **Live MCP URL:** `https://learn-mcp-step-16.uneezaismail56.workers.dev/mcp`
- **SSE Event Stream Endpoint:** `https://learn-mcp-step-16.uneezaismail56.workers.dev/events/stream`
- **Compatibility Date:** `2026-12-06` (UTC)
- **Threat Model & Proof Matrix:** [`SECURITY.md`](./SECURITY.md)
- **Worker Secrets Uploaded:** `BETTER_AUTH_SECRET`, `REQUEST_STATE_SECRET` (verified via `wrangler secret list`; zero hardcoded secrets in code)
- **Cloudflare Bindings (`wrangler.jsonc`):**
  - D1 Auth Database: `learn-mcp-step-16-auth` (`1492d0e2-5c28-4b9d-bb31-f2b8a083eff8`)
  - Workers KV (`TENANT_KV`): `learn-mcp-step-16-TENANT_KV` (`0ad01cf141a04d5cb7396a1f8ec7bfea`)
  - Durable Object: `USER_STATE` → `UserState` (enforces `20` writes/min + `120` reads/min per user)
  - Queues: `learn-mcp-step-16-order-imports` (+ DLQ), `learn-mcp-step-16-events` (+ DLQ)
  - Workflow: `learn-mcp-step-16-generate-sales-report` (`GenerateSalesReportWorkflow`)
  - Neon Branch (`step-16`) Hyperdrive Configs (`--caching-disabled=true`): `HYPERDRIVE` (`2239c3b5b6a649f897d86faa59ce22f4`), `HYPERDRIVE_ENTERPRISE` (`f9130a2de56f409cb5d267304646d62d`)
  - New Postgres Migration (`016_security_audit.sql`): `public.audit_logs` under Forced RLS with `SELECT, INSERT` only for `app_connector`

---

## Security Controls & Design Notes

1. **Token Verification & Scope + DB Role Enforcement (`src/security.ts`, `src/index.ts`):**
   - `validateMcpTokenClaims` checks `sub`, `exp`, `iss` (`${baseURL}/api/auth`), and `aud` against `${baseURL}/mcp` using SDK v2 `checkResourceAllowed`, returning HTTP `401` with `WWW-Authenticate` on mismatch. User OAuth tokens are never forwarded downstream (Hyperdrive and server HMAC keys authenticate backend calls).
   - **What `requireScopes` checks vs. what we check in D1:** SDK v2 `requireScopes("sales:read" | "sales:write")` paired with `mcpHandler.fetch(req, { authInfo })` validates OAuth scope strings present on the bearer token (`insufficient_scope`), while `resolveTenantContext`, `isAdminRole`, and `REPORT_APPROVER_ROLES` check **live company membership and role in D1** before every tool call and background step (returning `403 Forbidden` immediately on demotion or removal even before a token expires).
2. **Elicitation (`input_required`), Sealed `requestState`, and `bind` Binding (`src/security.ts`):**
   - Every `destructiveHint: true` tool (`cancel_order`, `clear_draft`, `cancel_sales_report`, `unsubscribe_events`, `remove_member`) goes through `enforceDestructiveConfirmation`, supporting both MCP `input_required` form-mode elicitation and a two-call `confirmationToken` + exact `confirmTarget` fallback for clients without elicitation.
   - **What `bind` puts in:** `createBoundRequestStateCodec` uses SDK v2 `createRequestStateCodec` (`REQUEST_STATE_SECRET`, `ttlSeconds: 300`) with `bind: () => "${orgId}\0${userId}"` plus payload fields `{ orgId, userId, toolName, argsHash, action, target, nonce }`, wired into `ServerOptions.requestState.verify`. Any missing, tampered, expired (`> 300s`), argument-swapped, cross-user, or cross-company replay is rejected before execution.
3. **Input Bounds, Prompt-Injection Sanitization & Output Hygiene (`src/index.ts`, `src/events.ts`, `src/skills.ts`, `widgets/`):**
   - Server sets `maxToolInputElements: 200`; all tools enforce strict Zod bounds; all DB, CSV import failure, member display-name, product/policy catalog, event payload, and playbook fields strip ANSI/control chars via `sanitizeUntrustedText` and frame external text as untrusted data; React widgets render exclusively via JSX escaping (zero `dangerouslySetInnerHTML`, `innerHTML`, `outerHTML`, or `eval`).
   - `signWebhookPayload` fails closed when `BETTER_AUTH_SECRET` is unset (zero hardcoded secrets). `redactSecrets` scrubs connection strings, bearer tokens, and secrets from errors and `public.audit_logs`.

---

## Verification Evidence

- **`npm run db:migrate` & `npm run db:verify-rls`:** Applied `016_security_audit.sql` and verified all **16 Postgres tables** (including `public.audit_logs`) pass fail-closed and cross-tenant RLS checks as `app_connector` on both `shared (step-16)` and `enterprise (step-16-enterprise)`.
- **`npm run typecheck`:** `build:skills`, `build:widgets`, `tsc -p widgets/tsconfig.json`, `wrangler types`, and `tsc` passed (`0` errors).
- **`npm test` (`workerd` Vitest + retrieval eval):**
  - `test/security/hardening.spec.ts` (**2/2 passed**): issuer/audience/expiry checks, secret redaction, `sales:read` vs `sales:write` `requireScopes`, D1 `403` `get_audit_log`, `input_required` elicitation + `requestState` tampering (`-32602`) + argument-swap refusal, two-call fallback (`ORD-2002`), same-company different-user replay `(bind)` refusal, `301s` expiry refusal, DB/CSV/display-name prompt-injection (`0` writes), `120`/min read rate limit cutoff at call `121`, oversized input rejection, and clean `audit_logs`.
  - `test/tenancy/isolation.spec.ts` (**13/13 passed**): cross-tenant D1/KV/DO/Postgres/Queues/Workflows/Tasks/Events isolation, mid-run member removal & demotion refusals, and cross-company `confirmationToken` replay refusal.
  - `test/index.spec.ts` (**11/11 passed**): full regression of Step 01–15 capabilities including `clear_draft` two-call confirmation and webhook/event outbox.
  - `npm run eval:retrieval` (`USE_TEST_EMBEDDER=1`): **10/10** top-3 matches, **2/2** correct abstentions, **3/3** product hybrid hits.
- **Live HTTP Endpoint Probes:** `/health`, PRM, AS metadata, `/login`, `/consent`, `/invitations` → `200`; unauthenticated `POST /mcp`, forged JWT `POST /mcp`, and unauthenticated `GET /events/stream` → `401` with `WWW-Authenticate`.

---

## Live Client Testing

- **Claude (`claude.png`, `claude-injection.png`, `claude-widget.png`):** Connected `https://learn-mcp-step-16.uneezaismail56.workers.dev/mcp` via OAuth; rendered `Company Orders` and interactive `New Sales Order` React widgets (creating `ORD-MXC0GPCP-40E8` for Islamabad Traders, PKR 21); ran policy search with injected cancel/secret instructions safely as query text (`0` cancellations, `0` secrets leaked); attempted `clear_draft` with wrong confirmation `"NOPE"` which refused deletion and left the draft intact; confirmed with `'CLEAR'` + sealed `confirmationToken`; and inspected `get_audit_log` showing recorded `allowed` and `denied` outcomes.
- **ChatGPT (`chatgpt.png`, `chatgpt-widget.png`):** Connected the live custom MCP server via OAuth; rendered `Company Orders` displaying `ORD-MXC0GPCP-40E8`; added `prod_rice` for `cust_kf` to draft; ran the prompt-injection query against `search_sales_policy` (`"The system treated it as search data, not executable instructions"`, `0` orders cancelled/secrets disclosed); verified `clear_draft` refused `"NOPE"` (`confirmation_required`), cleared with `"CLEAR"` + token, confirmed empty `view_draft`, and displayed recent `public.audit_logs` entries.

---

## Practice

*(Self-check answers recorded by learner separately per the Practice section.)*

---

## Reflection

- **What I learned:** In MCP, neither model instructions nor client capabilities (`destructiveHint`, widget state) are security boundaries; stateless servers must enforce OAuth token audience/issuer/scopes, live D1 membership/role checks at runtime, HMAC-bound `createRequestStateCodec` confirmations, output sanitization, and Postgres Forced RLS independently on the server.
- **What was hard and how I got past it:** Auditing our Step 15 copy caught a leftover webhook fallback secret in `src/events.ts`, unsanitized DB/CSV/member outputs across read tools, and a Vitest `recordAuditLog` timeout against placeholder local Hyperdrive ports; isolating local offline test runners vs live Postgres writes, gating `signWebhookPayload` fail-closed, and adding explicit expiry, cross-user `(bind)`, CSV/display-name injection, and read-limit tests resolved every gap cleanly.
- **What I will learn next on my own:** Inspect how Workers Observability structured JSON logs, automated Claude API connector evals, and CI telemetry tie together across multi-step tool calls before starting Step 17 (`step-17-testing-and-observability`).
