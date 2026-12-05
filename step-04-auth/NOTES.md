https://learn-mcp-step-04.uneezaismail.workers.dev/mcp

# Step 04: Adding Authorization with Better Auth and D1 — Notes

- **Live MCP URL:** `https://learn-mcp-step-04.uneezaismail.workers.dev/mcp`
- **Health Check URL:** `https://learn-mcp-step-04.uneezaismail.workers.dev/health`
- **Worker Name:** `learn-mcp-step-04` (`compatibility_date: 2026-12-05`, no `nodejs_compat` flag, TypeScript 7 `noEmit`)
- **Cloudflare D1 Database:** `learn-mcp-step-04-auth` (`c7159661-5c15-4134-916c-eb1bc76d8d1a`)
- **Cloudflare KV Namespace:** `learn-mcp-step-04-notes` (`8e1bcb4b0e8f4ff89128d934743468e4`)
- **Project Defence Video (Milestone 1):** *(Pending — record up to 5 min and add link here before tagging `step-04-done`)*
- **Done when:** Unauthenticated `/mcp` calls return `401` with discovery metadata, Claude and ChatGPT sign in through OAuth 2.1, every note is isolated per company and user (`org:<orgId>:user:<userId>:note:<noteId>`), and `list_company_members` blocks non-admins.

## How I Built It

- **OAuth 2.1 server + protected `/mcp` (`src/auth.ts`, `src/index.ts`, `src/auth-pages.ts`):** Better Auth runs inside the Worker with `@better-auth/mcp`, `jwt()`, and the `organization()` plugin, backed by Cloudflare D1 (`migrations/0001_better_auth.sql`). Unauthenticated `/mcp` requests get `401 Unauthorized` with `WWW-Authenticate` pointing to `/.well-known/oauth-protected-resource/mcp`. Signed-in requests verify the JWT (`issuer`, `audience`, `exp`) via `requireMcpAuth`.
- **Client registration (`@better-auth/cimd` + `src/cimd-fetch.ts`):** Supports Client ID Metadata Documents (`mcp-2026-07-28`), which Claude and ChatGPT use by pointing `client_id` to their HTTPS metadata JSON, with Dynamic Client Registration kept as a fallback. `fetchClientMetadataResource` blocks `http://`, private/loopback IP ranges, and `301/302/303/307/308` redirects while allowing `304 Not Modified`.
- **Companies, roles, and per-user KV keys:** On first sign-up, `databaseHooks.user.create.after` creates a personal company in `organization` and assigns the user as `admin` in `member`. On every `/mcp` call, `resolveTenantContext` looks up the caller's current company membership and role in D1 (never trusting a tool input for `orgId` or `userId`). All KV keys use `org:<orgId>:user:<userId>:note:<noteId>`, and `list_company_members` returns a `403`-style `isError: true` message for `member` callers.
- **Module-level handler (`agents/mcp/server` + `@modelcontextprotocol/server`):** `createMcpHandler` is created once at module level and receives `{ env, authCtx }` per request through `AsyncLocalStorage`, so no request or user identity lives in module scope.
- **SSO & Enterprise-Managed Authorization (`@better-auth/sso`, `migrations/0002_sso.sql`, `src/auth.ts`, `src/auth-pages.ts`):**
  - **Company SSO (OIDC / SAML):** Added `@better-auth/sso` with `ssoProvider` in D1 (`0002_sso.sql`), `domainVerification: { enabled: true }` (so unverified company domains are blocked before IdP redirect), `organizationProvisioning: { disabled: false, defaultRole: "member" }`, and an optional **"Sign in with Company SSO"** domain form on `/login` calling `/api/auth/sign-in/sso`. When a user's email domain matches a verified `ssoProvider` with an `organizationId`, `databaseHooks.user.create.after` skips creating a duplicate personal company so the employee joins only their company's org.
  - **How SSO fits with MCP connector OAuth:** SSO replaces only the email/password step when signing in to `/login` — Better Auth still runs the outer OAuth 2.1 + PKCE/CIMD flow with Claude/ChatGPT, mints the MCP access token with `org_id`, and `resolveTenantContext` still verifies the caller's live D1 `member` row and `role` (`admin` vs `member`) on every `/mcp` call.
  - **Enterprise-Managed Authorization (ID-JAG) vs user-level SSO:** With standard SSO, employees still walk through a browser OAuth login and consent prompt. Enterprise-Managed Authorization (ID-JAG) lets a company IT admin pre-authorize an MCP client inside their IdP once; the client then presents a short-lived ID-JAG assertion from the IdP directly to our token endpoint so employees skip browser sign-in/consent. Supporting ID-JAG requires verifying the IdP's JWKS signature, `iss`, `aud` (our server), `exp`/`nbf`, `jti` replay protection, approved `client_id`, and mapping `sub`/`email` to D1 company membership. Inspected the installed `better-auth`, `@better-auth/mcp`, and `@better-auth/sso` (`1.7.29`) packages: Better Auth does **not** support ID-JAG yet, so per the step instructions only standard OIDC/SAML SSO is implemented here.

## How to Run, Check & Deploy

```bash
cd step-04-auth
npm install
cp .dev.vars.example .dev.vars   # fill BETTER_AUTH_SECRET locally (never commit .dev.vars)
npm run typecheck                 # wrangler types && tsc (TypeScript 7, noEmit)
npm test                          # Vitest + @cloudflare/vitest-plugin (7/7 tests in workerd with D1 + KV)
npm run dev                       # Local Worker at http://localhost:8787/mcp
npm run deploy                    # Deploy to https://learn-mcp-step-04.uneezaismail.workers.dev/mcp
```

- **Local runtime checks (`workerd`):** `npm run typecheck` passed (`0` errors) and `7/7` tests passed in `workerd` using the real `0001_better_auth.sql` + `0002_sso.sql` D1 schema and local KV binding (`NOTES`), covering `/health`, `401` + `WWW-Authenticate`, `/.well-known/oauth-protected-resource/mcp`, cross-user KV note isolation across real SDK v2 handlers, `list_company_members` role checks + immediate D1 demotion/removal checks, `cimd-fetch.ts` SSRF/redirect rules, and `@better-auth/sso` unverified-domain blocking + verified-domain IdP redirect URL generation.
- **Live deployed checks:** Applied `0002_sso.sql` to remote D1 (`learn-mcp-step-04-auth`), redeployed `learn-mcp-step-04`, and verified `GET /health` (`200 OK`, includes `Enterprise SSO`), `GET /.well-known/oauth-protected-resource/mcp` (`200 OK`), unauthenticated `POST /mcp` (`401` with `WWW-Authenticate` header), unauthenticated `GET /api/auth/sso/providers` (`401`, route live), and `GET /login` (`200 OK`, includes `/api/auth/sign-in/sso`).

## Testing in Claude and ChatGPT

- **Claude (`claude.png`):** Connected `learn-mcp-step-04`, completed OAuth sign-in and consent, created `"Step 04 Auth Test"` (`note_1795780210020_k8zlk`), listed notes, and called `list_company_members` as `admin` (private email redacted).
- **ChatGPT (`chatgpt.png`, `chatgpt-2.png`):** Connected `learn-mcp-step-04` with OAuth, retrieved `"Step 04 Auth Test"` (`chatgpt.png`), and verified `list_company_members` showing the `admin` role and company ID (`chatgpt-2.png`, private email redacted).

## Reflection

- **What I learned:** How Better Auth handles OAuth 2.1, CIMD, company organizations, and OIDC/SAML SSO on Cloudflare Workers and D1, and why tenant and role checks must run in D1 on every request.
- **What was hard and how I got past it:** Upgrading the server and tests to MCP SDK v2 with Vitest in `workerd` without breaking D1, then wiring SSO with domain verification so unverified domains stay blocked.
- **What I will learn next on my own:** How to move business data out of KV into Neon Postgres with proper relational tables in Step 05.
