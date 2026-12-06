# Security Threat Model & Hardening — Step 18 (`learn-mcp-step-18`)

This document records the threat model for Stockroom's remote MCP server (`learn-mcp-step-18` & `learn-mcp-step-18-staging`), the controls implemented for every ranked threat, secret rotation procedures, and the automated tests in `test/security/` (`test/index.spec.ts` and `test/tenancy/isolation.spec.ts`) that prove each mitigation.

---

## 1. Assets to Protect

| Asset | Location | Impact if Compromised |
| --- | --- | --- |
| Multi-tenant business data (`16` tables) | Neon Postgres (`neondb`, `stockroom_enterprise`) | Cross-tenant data leak, unauthorized order modification/cancellation |
| Authentication & company membership store | Cloudflare D1 (`learn-mcp-step-18-auth` / `learn-mcp-step-18-staging-auth`) | Privilege escalation, deleted member retaining access, forged tenant context |
| Per-user strongly consistent state | `UserState` Durable Object (`org:<orgId>:user:<userId>`) | Draft order tampering, rate-limit bypass, subscription hijacking |
| Tenant-scoped cache | Workers KV (`TENANT_KV`) | Cross-tenant cache poisoning / stale settings leakage |
| Server signing & auth keys | Worker secrets (`BETTER_AUTH_SECRET`, `REQUEST_STATE_SECRET`) | Forged OAuth JWTs, forged webhook signatures, forged `requestState` confirmations |
| Background delivery & job pipelines | Queues (`ORDER_IMPORTS_QUEUE`, `EVENTS_QUEUE`), Workflow (`SALES_REPORT_WORKFLOW`) | Stale-authority writes after user removal/demotion, SSRF via webhooks |

## 2. Attacker Classes & Entry Points

1. **Unauthenticated Internet Attacker:** Probing `/mcp`, `/events/stream`, `/health`, `/api/auth/*`.
2. **Wrong-Audience / Expired Token Holder:** Replaying an OAuth token issued for another service (e.g., billing API) or another Worker against `/mcp` or `/events/stream`.
3. **Cross-Tenant Authenticated User (`Company B`):** Calling tools, `order://` resources, `tasks/get`, `events/poll`, or `requestState` / `confirmationToken` replays targeting `Company A`.
4. **Demoted or Removed Insider (`Company A`):** Using a previously valid token, an in-flight Workflow/Queue/Event job, or a read-only (`sales:read`) token to execute `sales:write` or admin actions (`403` required).
5. **Untrusted Data / Indirect Prompt Injection Author:** Writing malicious instructions into CSV imports, customer/product display names, policy docs, company playbooks, or event payloads.
6. **SSRF / Internal Network Prober:** Supplying `http://`, `localhost`, RFC 1918, `169.254.169.254`, or redirecting URLs to CIMD metadata or Event webhooks.

---

## 3. Ranked Top Risks, Mitigations & Proof Tests

| Rank | Risk | Entry Point | Control & Defense in Depth | Proving Test |
| --- | --- | --- | --- | --- |
| **1 (Critical)** | **Wrong-audience, wrong-issuer, or expired token replay / Token passthrough** | `POST /mcp`, `GET /events/stream` | `validateMcpTokenClaims` checks `sub`, `exp`, `iss`, and `aud` against `${baseURL}/mcp` using `checkResourceAllowed`, rejecting mismatched tokens with HTTP `401`. Downstream calls use Hyperdrive / server HMAC secrets only — never user tokens. | `test/security/hardening.spec.ts` ("enforces token issuer, audience (this MCP server only), expiry, and secret redaction") + `test/index.spec.ts` (401 on unauth `/mcp`) |
| **2 (Critical)** | **Cross-tenant data, task, event, or resource access** | Tools, `order://{id}`, `tasks/*`, `events/*`, `TENANT_KV`, `UserState` DO | `orgId` resolved solely from verified token + D1 `member` table (`resolveTenantContext`), Forced RLS on all `16` Postgres tables as `app_connector` (`NOBYPASSRLS`), tenant-prefixed KV/DO names (`org:<orgId>:...`). | `test/tenancy/isolation.spec.ts` (`13` cross-tenant tests) + `npm run db:verify-rls` |
| **3 (High)** | **Unconfirmed, replayed, or argument-swapped destructive actions** | `cancel_order`, `remove_member`, `cancel_sales_report`, `unsubscribe_events`, `clear_draft` | SDK v2 `createRequestStateCodec` sealed with `REQUEST_STATE_SECRET` (`ttlSeconds: 300`), bound via `bind` (`orgId`, `userId`, method) + payload `argsHash` + exact typed confirmation text (`confirmTarget`); wired into `ServerOptions.requestState.verify` (`-32602`), plus signed two-call `confirmationToken` fallback. | `test/security/hardening.spec.ts` (tampered, expired, argument-swapped, & same-company other-user replay refusals) + `test/tenancy/isolation.spec.ts` (cross-company `confirmationToken` replay refusal) |
| **4 (High)** | **Stale authority in background Workflows, Queues, Tasks & Events** | `ORDER_IMPORTS_QUEUE`, `EVENTS_QUEUE`, `SALES_REPORT_WORKFLOW`, `tasks/update` | Every background payload carries `TenantEnvelope`; handlers re-check D1 `member` role/existence right before each consequential action (`processOrderImportBatchMessage`, `executeSalesReportWorkflow`, `processEventOutboxMessage`, `tasks/update`). | `test/tenancy/isolation.spec.ts` (member removal & admin demotion mid-run tests across Queues, Workflows, Tasks & Events) |
| **5 (High)** | **Indirect prompt injection via DB/CSV/Event/Widget text** | `create_order`, `list_orders`, `bulk_import_orders`, `get_import_status`, `list_recent_events`, `list_company_members`, `get_company_playbook`, React widgets | `sanitizeUntrustedText` strips control chars/ANSI codes, tool outputs mark DB/CSV/event/display-name text explicitly as untrusted data, destructive writes require server-side confirmation (`requestState` / `confirmationToken`), and all widgets render solely via React JSX escaping (zero `dangerouslySetInnerHTML`/`innerHTML`/`outerHTML`/`eval`). | `test/security/hardening.spec.ts` (injected instruction in order DB name, CSV import failure row, member display name, & event payload causes `0` unauthorized writes + widget XSS check) + `test/index.spec.ts` (company playbook fence injection defense) |
| **6 (Medium)** | **Over-privileged OAuth tokens / Missing RBAC** | All read & write tools | Every tool declares `requireScopes("sales:read")` or `requireScopes("sales:write")` via `McpHandlerRequestOptions.authInfo` **plus** live D1 role verification (`isAdminRole` / `REPORT_APPROVER_ROLES`) returning clear `403` errors. (`requireScopes` checks OAuth token scopes; D1 checks verify live company role.) | `test/security/hardening.spec.ts` (`sales:read` token refused on write tool; `member` role refused `403` on `get_audit_log`) + `test/tenancy/isolation.spec.ts` (`403` after demotion/removal) |
| **7 (Medium)** | **SSRF via Event webhooks & CIMD URLs** | `events/subscribe`, `subscribe_events`, `@better-auth/cimd` | Shared `assertPublicHttpsUrl` & `safePublicHttpsFetch` (`src/cimd-fetch.ts`): strict `https:`, rejects credentials, blocks `localhost`, RFC 1918, `127.0.0.0/8`, `169.254.0.0/16`, `100.64.0.0/10`, IPv6 `fc00::/7`, `fe80::/10`, `::ffff:`, uses `redirect: "manual"` and rejects `3xx`. | `test/index.spec.ts` (CIMD SSRF IP matrix + Event webhook SSRF/`302` redirect test) |
| **8 (Medium)** | **Unbounded inputs / Denial-of-Wallet abuse** | `list_orders`, `bulk_import_orders`, `generate_sales_report`, read & write tools | Strict Zod `.min`/`.max`/regex/enum bounds + `maxToolInputElements: 200`, 32 KiB widget payload budget, and `UserState` DO sliding-window per-user rate limits (`20` writes/min, `120` reads/min). | `test/security/hardening.spec.ts` (oversized `limit` refused early + `120`/min read rate limit blocking call `121`) + `test/index.spec.ts` (20/min parallel write rate limit) |
| **9 (Medium)** | **Secret or PII exposure in code, logs, errors & audit trail** | Error responses, logs, `public.audit_logs`, tool outputs | `redactSecrets` scrubs connection strings/Bearer tokens/HMAC secrets; no hardcoded webhook fallback secrets; structured `public.audit_logs` records only `(org_id, audit_id, user_id, actor_role, tool_name, outcome, duration_ms, summary)` under Forced RLS (`SELECT, INSERT` only for `app_connector`). | `test/security/hardening.spec.ts` (secret redaction + `016_security_audit.sql` + `audit_logs` PII-free verification) |

---

## 4. Secret Inventory & Rotation Procedures

| Secret / Credential | Purpose | Storage | Rotation Procedure |
| --- | --- | --- | --- |
| `BETTER_AUTH_SECRET` | Signs OAuth sessions, JWTs, webhook HMACs, task state | Wrangler secret + `.dev.vars` (gitignored) | Generate new 32-byte hex key (`openssl rand -hex 32`), run `npx wrangler secret put BETTER_AUTH_SECRET`, and re-authenticate active OAuth sessions. |
| `REQUEST_STATE_SECRET` | Dedicated HMAC-SHA256 key for `createRequestStateCodec` confirmations | Wrangler secret + `.dev.vars` (gitignored) | Rotate via `npx wrangler secret put REQUEST_STATE_SECRET`; pending 5-minute confirmations expire cleanly and users re-confirm safely. |
| `DATABASE_URL` / `ENTERPRISE_DATABASE_URL` | Neon `neondb_owner` DDL migration credential | `.dev.vars` ONLY (never uploaded to Worker) | Rotate `neondb_owner` password in Neon Console and update local `.dev.vars`. |
| `app_connector` role password | Least-privilege Postgres runtime credential (`NOBYPASSRLS`) | Cloudflare Hyperdrive configs | `ALTER ROLE app_connector WITH PASSWORD '<new>';`, update both Hyperdrive configs with `wrangler hyperdrive update ... --caching-disabled=true`. |
