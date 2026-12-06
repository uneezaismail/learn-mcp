https://learn-mcp-step-18.uneezaismailmcp.workers.dev/mcp

## Step 18 Summary: Production Deploy, Staging Gate, Rollbacks & Cross-Client Testing

### Live Environments & Zero-Cost Routing
- **Production URL:** `https://learn-mcp-step-18.uneezaismailmcp.workers.dev/mcp` (`environment: production`, `APP_VERSION: 1.0.0`, Neon branch `step-18` + dedicated D1 `learn-mcp-step-18-auth` + dedicated KV/Queues/DLQs/Workflow/Hyperdrives + separate Worker secrets)
- **Staging URL:** `https://learn-mcp-step-18-staging.uneezaismailmcp.workers.dev/mcp` (`environment: staging`, `APP_VERSION: 1.0.0`, Neon branch `step-18-staging` + dedicated D1 `learn-mcp-step-18-staging-auth` + dedicated KV/Queues/DLQs/Workflow/Hyperdrives + separate Worker secrets)
- **Custom Domain Note ([Quratulain Zero-Cost AI Workflow](../docs/quratulain-zero-cost-ai-workflow.md)):** Using Cloudflare's free `workers.dev` subdomains instead of purchasing a paid domain ($10–$12/yr). `wrangler.jsonc` includes the documented `custom_domain` configuration pattern under `env.production`; if switching to a custom domain later, all OAuth clients must reconnect because the token audience (`BETTER_AUTH_URL`) changes.

---

### Verification & Isolation Proof

1. **Automated Tests & Boundary Checks (Workers Runtime):**
   - `npm run typecheck`: clean (`0` errors; `wrangler types` generates `Cloudflare.StagingEnv` & `Cloudflare.ProductionEnv`).
   - `bash scripts/check-architecture.sh`: `PASS: All ARCHITECTURE.md boundary rules verified across src/ and widgets/.`
   - `npm run db:verify-rls`: all `16` RLS tables passed as `app_connector` on both `step-18-staging` (`shared` + `enterprise`) and `step-18` production (`shared` + `enterprise`).
   - `npm test`: `5` test files / **`32 passed (32)`**, `eval:retrieval` **`10/10`**, **`2/2`** abstentions, **`3/3`** product hits (`threshold: 0.48`), and `npm run evals -- --dry-run` (`30` prompts / `36` tools).

2. **Staging vs Production Tenant Isolation Proof:**
   - Executed order creation (`ORD-MXCBCXYN-OFMH`) and settings update (`salesThreshold: 7777`) on **Staging** (`staging-isolation.png`).
   - Verified on **Production** in both ChatGPT (`chatgpt-4.png`) and `claude.ai` (`claude-4.png`) that `ORD-MXCBCXYN-OFMH` returns `Not found` and `get_company_settings` remains at `salesThreshold: 1000` (proving D1, KV, DO, Queues, and Neon branches share zero data or settings).

3. **Bug Caught Live & Shipped Safely (`0.45 -> 0.48` Abstention Threshold Calibration):**
   - During live ChatGPT testing on Production, `search_sales_policy` returned `credit_terms.md:2` (`0.4567`) for `"company pizza budget"` because `POLICY_SIMILARITY_THRESHOLD` was `0.45`.
   - Calibrated `POLICY_SIMILARITY_THRESHOLD = 0.48` in `src/embeddings.ts` and `evals/retrieval.json`, re-ran `npm test`, redeployed **Staging** (`8155c5f8-6217-4b81-b4f5-d5b2f83189bb`) and **Production** (`12837f60-8497-483f-bfea-525a0daf4caa`), and re-verified across live `claude.ai` (`claude-4.png`), Claude Desktop (`claude-5.png`), and ChatGPT (`chatgpt-5.png`: `abstained: true`, `threshold: 0.48`, `topSimilarity: 0.4567`).

4. **Cross-Client Test Plan (`CROSS_CLIENT_TEST_PLAN.md`):**
   - **`claude.ai` (Primary):** Verified all onboarding checks + `T01`–`T12` + staging/prod isolation (`claude.png`, `claude-2.png`, `claude-3.png`, `claude-4.png`).
   - **Claude Desktop:** Verified onboarding checks + Prompt 2 (`T05 clear`, `T09`–`T12`, plus `0.48` abstention in `claude-5.png`); `T01`–`T04` and `T06`–`T08` remain unchecked on Desktop as they were exercised on primary `claude.ai` against the same Production deployment.
   - **ChatGPT (Custom MCP):** Verified all onboarding checks + `T01`–`T12` (`OrdersTable`, 2-bar `SalesChart`, `OrderForm`, `TaskStatus`, bulk import, approval workflow, sealed `clear_draft`, staging isolation, and live `0.48` abstention; `chatgpt.png`, `chatgpt-2.png`, `chatgpt-3.png`, `chatgpt-4.png`, `chatgpt-5.png`).

5. **CI/CD & Practice Rollback (`RELEASE.md`, `.github/workflows/step-18-ci-cd.yml`, `ci.png`):**
   - **Verified GitHub Actions Run (`ci.png`):** Run `#3` (`7edbe76` on `main`) completed green (`1m 45s`, `Artifacts: 1`): `verify` (`28s`) -> `deploy-staging` (`40s`, live dual-DB 16-table RLS + `verify:ci-gates` via `vars.ZERO_COST_MANUAL_EVAL_APPROVED`) -> paused for GitHub Environment **`production` Required Reviewers** manual approval -> `deploy-production` (`34s`).
   - **Hardened Release Pipeline:** `verify` builds `src/generated/` once, records `ci-artifact.sha256`, and uploads `step-18-generated-bundle-<sha>`; `deploy-staging` and `deploy-production` verify those checksums and promote the identical bundle via `deploy:staging:ci` / `deploy:production:ci`. `deploy-staging` also runs live `npm run db:verify-rls` against Neon `step-18-staging` (`STAGING_DATABASE_URL`) and enforces `npm run evals` or (under Zero-Cost mode) `npm run evals -- --dry-run` + `npm run verify:ci-gates` without silent bypasses.
   - **Practice Rollback Output (Sanitized Terminal Log):**
     ```text
     $ curl -fsS https://learn-mcp-step-18.uneezaismailmcp.workers.dev/health
     {"status":"ok","environment":"production","version":"1.0.1",...}   # deployed version acd10608-ba34-4f40-a4ae-99cec6faf869
     $ npx wrangler rollback --env production --message "Step 18 practice rollback from 1.0.1 to 1.0.0" --yes
     Successfully rolled back to version 4356511a-6ecc-44be-98a8-4d26353ed4d2
     $ curl -fsS https://learn-mcp-step-18.uneezaismailmcp.workers.dev/health
     {"status":"ok","environment":"production","version":"1.0.0",...}   # APP_VERSION reverted to "1.0.0" in wrangler.jsonc
     ```
   - **Neon RLS Verification Summary (`npm run db:verify-rls`):**
     ```text
     Passed all 16-table RLS checks as app_connector (including audit_logs, event_outbox, reports & company_playbooks) on shared (step-18 / step-18-staging).
     Passed all 16-table RLS checks as app_connector (including audit_logs, event_outbox, reports & company_playbooks) on enterprise.
     ```

---

### Milestone Gates (Complete Before Tagging `step-18-done`)
- **Second-AI Review (`step-18-review.zip` + second-pass fixes):**
  - `H1` *(Production Required Reviewers)*: Configured in GitHub Settings (`Environments -> production -> Required reviewers`) and verified across manual approval runs (`ci.png`, Run `#3`, `7edbe76`, `Artifacts: 1`).
  - `H2` *(No silent or hardcoded CI eval bypass)*: Added `scripts/verify-ci-gates.mjs` (`verify:ci-gates`) requiring either `ANTHROPIC_API_KEY` or externally configured GitHub `staging` Environment variable `ZERO_COST_MANUAL_EVAL_APPROVED=true` (defaulting to `'false'` in YAML), validating committed `evals/results.md` (`30/30` `PASS`) and `CROSS_CLIENT_TEST_PLAN.md` (`claude.ai` `T01–T12`) while production promotion remains manual-approval-only (`REQUIRE_LIVE_ANTHROPIC_EVALS=true` disables Zero-Cost fallback).
  - `M1` *(Staging Neon RLS in CI)*: `deploy-staging` requires both `STAGING_DATABASE_URL` and `STAGING_ENTERPRISE_DATABASE_URL` and `scripts/verify-rls.mjs` strictly asserts `rlsRes.rows.length === 16` tables on both distinct databases.
  - `M2` & `L1` *(Test-plan honesty & execution logs)*: Aligned `CROSS_CLIENT_TEST_PLAN.md` and `NOTES.md` exactly with verified runs (`claude.ai` `T01–T12`, ChatGPT `T01–T12` including `chatgpt-5.png`, Desktop `T05 clear`, `T09–T12` with `T01–T04, T06–T08` explicitly marked open), linked `ci.png`, and added sanitized rollback + RLS CLI outputs.
  - `M3` *(Submission evidence)*: Verified `claude.png`..`claude-5.png`, `chatgpt.png`..`chatgpt-5.png`, `staging-isolation.png`, and `ci.png` in repo; **Project Defence Video** remains pending before final tag (Practice Questions in `README.md` are ungraded and excluded from milestone gating).
  - `M4` *(Build-once artifact promotion)*: Added `ci-artifact.sha256` + `upload-artifact` / `download-artifact` promotion of `src/generated/` across `verify -> deploy-staging -> deploy-production` (`deploy:staging:ci` and `deploy:production:ci` bind each target environment's `wrangler.jsonc` D1/KV/Hyperdrive/DO/Workflow resources without rebuilding skills or widgets).
- **Project Defence Video (<= 5 min):** `[PENDING — add unlisted public video link before tagging step-18-done]`

### Done by Hand or Skipped
- **Paid custom domain & paid live `ANTHROPIC_API_KEY` CI eval:** Skipped under [The Quratulain Zero-Cost AI Workflow](../docs/quratulain-zero-cost-ai-workflow.md); free `workers.dev` hosts (`learn-mcp-step-18-staging` and `learn-mcp-step-18`) + `npm run evals -- --dry-run` + full manual cross-client passes in `claude.ai`, Claude Desktop, and ChatGPT replace them.

### Reflection
- **What I learned:** Treating `staging` and `production` as completely separate Workers, D1 databases, Queues, secrets, and Neon branches lets me ship and verify changes safely before users see them, and `wrangler rollback` restores a bad release (`1.0.1 -> 1.0.0`) in seconds once `/health` exposes `APP_VERSION`.
- **What was hard and how I got past it:** Managing Cloudflare API token scopes and separate environment bindings (`env.staging` vs `env.production`) without sharing any resources with Step 17, and catching a real threshold edge case during live ChatGPT testing (`0.4567` passing `0.45` on `"company pizza budget"`) that we fixed cleanly (`0.48`) through staging into production.
- **What I will learn next on my own:** How to compose an intent-driven generative UI dashboard in Step 19 so the model assembles approved widgets dynamically from user goals.
