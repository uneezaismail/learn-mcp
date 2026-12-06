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
   - Calibrated `POLICY_SIMILARITY_THRESHOLD = 0.48` in `src/embeddings.ts` and `evals/retrieval.json`, re-ran `npm test`, redeployed **Staging** (`8155c5f8-6217-4b81-b4f5-d5b2f83189bb`) and **Production** (`12837f60-8497-483f-bfea-525a0daf4caa`), and re-verified on live Claude Web + Claude Desktop (`0.457 < 0.48` cleanly **abstained** in `claude-4.png` and `claude-5.png`).

4. **Cross-Client Test Plan (`CROSS_CLIENT_TEST_PLAN.md`):**
   - **`claude.ai` (Primary):** Verified `T01`–`T12` + staging/prod isolation (`claude.png`, `claude-2.png`, `claude-3.png`, `claude-4.png`).
   - **Claude Desktop:** Verified live Production flow + `0.48` abstention (`claude-5.png`).
   - **ChatGPT (Custom MCP):** Verified `T01`–`T12` (`OrdersTable`, 2-bar `SalesChart`, `OrderForm`, `TaskStatus`, bulk import, approval workflow, sealed `clear_draft`, staging isolation; `chatgpt.png`, `chatgpt-2.png`, `chatgpt-3.png`, `chatgpt-4.png`).

5. **CI/CD & Practice Rollback (`RELEASE.md`, `.github/workflows/step-18-ci-cd.yml`):**
   - Pipeline runs `verify` (`typecheck`, `check-architecture.sh`, `npm test`) on every push, auto-deploys `staging` + eval gate on `main` (`MIN_EVAL_PASS_RATE=0.95`, falling back to `--dry-run` under Zero-Cost mode), and gates `production` behind manual approval in GitHub Environment `production`.
   - **Practice Rollback Output:**
     - Deployed `APP_VERSION: "1.0.1"` (`acd10608-ba34-4f40-a4ae-99cec6faf869`) -> live `/health` returned `version=1.0.1`.
     - Ran `npx wrangler rollback --env production --message "Step 18 practice rollback from 1.0.1 to 1.0.0" --yes` -> restored `4356511a-6ecc-44be-98a8-4d26353ed4d2` (`LIVE AFTER ROLLBACK: version=1.0.0`) and reverted `APP_VERSION` in `wrangler.jsonc` back to `1.0.0`.

---

### Milestone Gates (Complete Before Tagging `step-18-done`)
- **Second-AI Review:** `[PENDING — paste Codex / second AI review findings & fixes before tagging step-18-done]`
- **Project Defence Video (<= 5 min):** `[PENDING — add unlisted public video link before tagging step-18-done]`

### Done by Hand or Skipped
- **Paid custom domain & paid live `ANTHROPIC_API_KEY` CI eval:** Skipped under [The Quratulain Zero-Cost AI Workflow](../docs/quratulain-zero-cost-ai-workflow.md); free `workers.dev` hosts (`learn-mcp-step-18-staging` and `learn-mcp-step-18`) + `npm run evals -- --dry-run` + full manual cross-client passes in `claude.ai`, Claude Desktop, and ChatGPT replace them.

### Reflection
- **What I learned:** Treating `staging` and `production` as completely separate Workers, D1 databases, Queues, secrets, and Neon branches lets me ship and verify changes safely before users see them, and `wrangler rollback` restores a bad release (`1.0.1 -> 1.0.0`) in seconds once `/health` exposes `APP_VERSION`.
- **What was hard and how I got past it:** Managing Cloudflare API token scopes and separate environment bindings (`env.staging` vs `env.production`) without sharing any resources with Step 17, and catching a real threshold edge case during live ChatGPT testing (`0.4567` passing `0.45` on `"company pizza budget"`) that we fixed cleanly (`0.48`) through staging into production.
- **What I will learn next on my own:** How to compose an intent-driven generative UI dashboard in Step 19 so the model assembles approved widgets dynamically from user goals.
