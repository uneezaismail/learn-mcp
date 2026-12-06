https://learn-mcp-step-11.uneezaismail.workers.dev/mcp

# Step 11 — Per-User State with Durable Objects

## Deployment Summary

- **Worker:** `learn-mcp-step-11` (Version ID `443c85a9-4214-4f0f-b517-06300bd58174`)
- **Live MCP URL:** `https://learn-mcp-step-11.uneezaismail.workers.dev/mcp`
- **Compatibility Date:** `2026-12-06` (UTC)
- **Durable Object Binding:** `USER_STATE` → class `UserState` (SQLite-backed migration `v1`, `new_sqlite_classes: ["UserState"]` so it stays within Workers Free limits)
- **D1 Auth Database:** `learn-mcp-step-11-auth` (`8826e8f8-71e6-4ba8-86b9-359571435b94`, remote `0001_better_auth.sql` & `0002_sso.sql` applied; #8 of 10 D1 slots)
- **Workers KV (`TENANT_KV`):** `learn-mcp-step-11-TENANT_KV` (`4f938f7a234b47139a724fd21641d893`)
- **Neon Branch:** `step-11` (branched from `step-10`), with migration `db/migrations/011_order_idempotency.sql` applied to both `neondb` and `stockroom_enterprise`
- **Hyperdrive Config (`--caching-disabled=true`):** `HYPERDRIVE` (`learn-mcp-step-11-shared`, ID `cb086f9313dd4a9c8f65bfeb070126bc`, #10 of Cloudflare Free's 10-Hyperdrive limit; `getTenantDbConfig` falls back gracefully to `HYPERDRIVE` without disturbing earlier graded steps' Hyperdrive configs)
- **Worker Secrets:** Only `BETTER_AUTH_SECRET`

---

## Durable Objects Architecture (`UserState`)

### 1. Stateless `/mcp` Handler + Stateful Per-User `UserState` vs Deprecated `McpAgent`
- `/mcp` stays completely **stateless** using `createMcpHandler` (`agents/mcp/server`). Every HTTP request authenticates the Bearer token, resolves `TenantContext` from D1, and invokes tools on a fresh `McpServer` bound to `AsyncLocalStorage`.
- Instead of the deprecated `McpAgent` pattern (one Durable Object holding an entire MCP protocol session in memory), state that truly needs strong consistency lives behind the authenticated user handle in `UserState` (`src/user-state.ts`).
- **Naming & Tenant Boundary:** `getUserStateStub` names every instance strictly using `tenantObjectName(tenantCtx, "user")` = `org:<orgId>:user:<userId>` (`src/tenant.ts`), derived exclusively from the verified OAuth token + D1 membership—never from tool arguments. Even two users sharing the same `userId` in different companies get distinct objects.

### 2. Multi-Call Draft Order Flow (`add_to_draft`, `view_draft`, `clear_draft`, `submit_draft`)
- `add_to_draft`: Validates customer & products belong to `tenantCtx.orgId` in Neon under Forced RLS, then merges quantities into the caller's `UserState` draft and schedules a 24h cleanup alarm. Follow-up calls can omit `customerId` to keep appending items to the active customer draft.
- `view_draft`: Read-only inspection of the current draft without spending the user's write-tool rate limit.
- `clear_draft`: Deletes the draft and clears its alarm.
- `submit_draft`: Checks rate limit, reads draft, writes the order into Neon via `create_order` with `draftId` (`db/migrations/011_order_idempotency.sql` adds `draft_id` + partial unique index `idx_orders_org_draft_id`), and clears the draft **only after** Neon succeeds. If Neon fails, the draft stays preserved; if a network error happens after Neon commits and the user retries, `create_order` returns the existing deduplicated order instead of creating a duplicate.

### 3. Exact Per-User Write Rate Limit (`20 / minute`)
- Checked at the start of every write tool (`create_order`, `add_to_draft`, `clear_draft`, `submit_draft`, `update_company_settings`, `invite_member`, `remove_member`, `update_company_playbook`, `add_policy_document`).
- Executed inside `this.ctx.storage.transaction` in `UserState` using a sliding 60-second timestamp array—serializing concurrent requests inside one object so 25 simultaneous `Promise.all` writes allow strictly 20 and reject 5 (unlike KV, which suffers read-modify-write races, or Workers' approximate edge rate-limit binding).
- When exceeded, returns an `isError: true` recoverable message specifying the limit (`20/min`), exact `retryAfterSeconds`, ISO `retryAt`, and explicit guidance not to retry sooner.

### 4. 24-Hour Stale Draft Alarm & Idle Behavior
- Each `add_to_draft` call sets `expiresAt = now + 24h` and calls `this.ctx.storage.setAlarm(expiresAt)`.
- When no requests arrive, Cloudflare automatically hibernates/evicts the `UserState` object from memory (zero compute cost while idle), keeping SQLite storage and the alarm intact on disk.
- At 24 hours, Cloudflare wakes the object and invokes `alarm()` to delete the expired draft and prune stale rate-limit timestamps.

---

## Verification Evidence

- **`npm run db:migrate` & `npm run db:verify-rls`:** Migration `011_order_idempotency.sql` applied on both `shared (step-11)` and `enterprise (step-11-enterprise)`, and all 9 RLS tables passed fail-closed & attacker checks as `app_connector` (`NOBYPASSRLS`).
- **`npm run typecheck`:** `build:skills`, `build:widgets`, `tsc -p widgets/tsconfig.json`, `wrangler types`, and `tsc` **passed** (`0` errors).
- **`npm test` (`workerd` Vitest + retrieval eval):**
  - `test/tenancy/isolation.spec.ts`: **9/9 passed** (including same-`userId` cross-company `UserState` DO isolation for drafts and rate limits)
  - `test/index.spec.ts`: **8/8 passed** (including multi-step draft build, failed-Neon preservation, idempotent `draft_id` deduplication, 25× `Promise.all` parallel write calls proving exact `20` allowed / `5` blocked, read-only `view_draft` while limited, and 24h `alarm()` cleanup)
  - `eval:retrieval` (`USE_TEST_EMBEDDER=1`): **10/10** top-3 hits, **2/2** correct abstentions, **3/3** product hybrid hits.
- **Live HTTP Endpoint Probes:** `/health` (`200`, `USER_STATE` DO metadata), PRM (`200`), OAuth AS (`200`), `/login`, `/consent`, `/invitations` (`200`), unauthenticated `POST /mcp` (`401`), unauthenticated `GET /api/auth/sso/providers` (`401`).

---

## Live Client Testing & Screenshots

- **ChatGPT (`chatgpt.com` custom MCP server):**
  - `chatgpt.png`: Starts draft order (`cust_kf`, 2 × `prod_rice`, `$42.00`, `Draft ID aa4683f1-...`, 24h expiry noted).
  - `chatgpt-2.png`: Adds 3 × `prod_oil` to the active draft (`$117.00`, same `Draft ID`).
  - `chatgpt-3.png`: `view_draft` → `submit_draft` (`ORD-MXBJ32ZA-PZVG`, `117.00`) → `view_draft` confirms `Draft successfully cleared`.
  - `chatgpt-4.png` & `chatgpt-5.png`: Fires 25 rapid calls hitting the 20/min `UserState` quota (`19` allowed after earlier calls / `6` rejected) showing `"Rate limit exceeded: maximum 20 write-tool calls per minute reached. Wait 7 second(s)... retrying sooner will fail"` and sliding-window countdown (`7s` down to `1s`).
- **Claude (`claude.ai`):**
  - `claude.png`: Demonstrates strong cross-client DO persistence (resumes the user's open `39`-unit draft across sessions to `41` units + adds `3 × prod_oil` = `936`, expires `07:46 UTC`).
  - `claude-2.png`: `view_draft` → `submit_draft` (`ORD-MXBJGJRW-Y412`, `936`) → `view_draft` confirms empty. Also documents Prompt #7's client pacing behavior: `claude.ai` paces sequential calls ~5s apart (~12 writes/min, below the 20/min threshold), while simultaneous 25× `Promise.all` bursts are verified directly in `workerd` Vitest (`test/index.spec.ts`) and live in ChatGPT (`chatgpt-4.png`).
- **Cloudflare Dashboard:** Visible under **Compute (Workers & Pages) → `learn-mcp-step-11` → Bindings → `USER_STATE` (`UserState`)** showing live SQLite DO instances (`org:<orgId>:user:<userId>`) and scheduled 24h alarms.

## Reflection

- **What I learned:** Durable Objects complement stateless MCP servers cleanly by giving each verified `(orgId, userId)` a single-threaded, strongly consistent SQLite store for short-lived drafts and exact 20/min write rate limits while keeping durable business orders under Forced RLS in Neon.
- **What was hard and how I got past it:** Hitting Cloudflare Free's 10-Hyperdrive limit required keeping Step 11 on its dedicated `learn-mcp-step-11-shared` config with `getTenantDbConfig` fallback instead of touching earlier steps' configs, and testing `alarm()` + `Promise.all` concurrency in `workerd` required `ctx.storage.transaction` plus dedicated per-test user IDs so rate-limit tests never starved draft tests.
- **What I will learn next on my own:** How to offload multi-row background bulk imports onto Cloudflare Queues in Step 12 (`step-12-queues`) with idempotent consumers, runtime D1 permission re-checks, and dead-letter queues.
