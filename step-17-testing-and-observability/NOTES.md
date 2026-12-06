https://learn-mcp-step-17.uneezaismailmcp.workers.dev/mcp

## Step 17 Plan & Implementation Summary

### What I Built
Hardened Stockroom's MCP App server with full automated Workers runtime testing, 30-prompt tool-choice evals, structured JSON logging and trace spans (`OBSERVABILITY.md`), and enforced architecture boundaries (`ARCHITECTURE.md`, `scripts/check-architecture.sh`, and GitHub Actions CI).

### Isolated Deployment & Zero-Deletion Compliance
To keep Steps 12–16 untouched while ungraded (avoiding the free-plan 10-Hyperdrive limit on the earlier Cloudflare account), Step 17 runs on a separate free Cloudflare account with dedicated isolated resources (`learn-mcp-step-17`, D1 `learn-mcp-step-17-auth`, KV `TENANT_KV`, dedicated queues/DLQs, dedicated Workflow `learn-mcp-step-17-generate-sales-report`, dedicated `step-17` Neon branch, and two Hyperdrive configs with query caching disabled).

---

### Verification & Test Plan Results

1. **Automated Workers Runtime Tests (`npm test` -> `@cloudflare/vitest-plugin`):**
   - `5` test files passed, **`32 passed (32)`**:
     - `test/unit/core.spec.ts` (`4` unit tests: error classification, structured tool log redaction/shape, core helpers)
     - `test/tenancy/isolation.spec.ts` (cross-tenant isolation across D1, KV, Neon RLS, DOs, Queues, Workflows, Tasks, Events)
     - `test/security/hardening.spec.ts` (OAuth token/scope enforcement, HMAC confirmation guards, prompt injection defense, rate limits, append-only audit logs)
     - `test/index.spec.ts` (`11` integration/runtime tests covering Workflows, Tasks, Queues, DOs, Skills, Widgets, Events)
     - `test/integration/mcp-e2e.spec.ts` (`2` end-to-end HTTP `/health`, 401 `/mcp`, Better Auth company isolation tests)
   - `npm run eval:retrieval` (`USE_TEST_EMBEDDER=1`): `10/10` policy citations, `2/2` abstentions, `3/3` product hybrid matches.
   - `npm run db:verify-rls`: all `16` RLS tables passed as `app_connector` on both `shared (step-17)` and `enterprise (step-17-enterprise)`.
   - `npm run typecheck`: clean (`0` TypeScript errors via `wrangler types && tsc`).

2. **Tool-Choice Evals & Quratulain Zero-Cost AI Workflow (`evals/`):**
   - **Why manual evals replaced live API execution:** No prepaid `ANTHROPIC_API_KEY` credits are available, so per [The Quratulain Zero-Cost AI Workflow](../docs/quratulain-zero-cost-ai-workflow.md), `scripts/evals.mjs` (`npm run evals`) is still implemented for CI (`--dry-run` validates all `30` prompts in `evals/prompts.json` across `36` registered MCP tools in `evals/tool-review.md`), while the live model pass was run manually in both **Claude (`claude.ai`)** and **ChatGPT**.
   - **Live Scores (`evals/results.md`):**
     - **Claude (`claude.ai`):** `30/30` First Pass (`100%`), `30/30` Final (`100%`)
     - **ChatGPT (Custom MCP Connector):** `30/30` First Pass (`100%`), `30/30` Final (`100%`)
   - Placeholder-ID prompts (`ORD-1001`, `imp_12345`, `rpt_abc123`, `evt_thresh_1`, `exstaff@stockroom.test`) selected the exact expected tools/arguments and cleanly exercised server `Not found` enforcement and audit logging; `clear_draft` (`E09`) and `unsubscribe_events` (`E20`) exercised two-call sealed confirmation.
   - **Screenshots:** `claude.png`, `claude-chart.png`, `chatgpt.png`, `chatgpt-chart.png`, `chatgpt-task.png` (redacted / email-free, verifying all 4 interactive React widgets + live eval runs).

3. **Observability (`src/observability.ts`, `OBSERVABILITY.md`, `trace.png`, `trace-spans.png`, `metrics.png`):**
   - Enabled Workers `logs` (`invocation_logs: true`) and `traces` (`head_sampling_rate: 1`) in `wrangler.jsonc`.
   - Instrumented `mcp.tool.*` calls, `neon.forTenant` queries, Queue batches (`queue.order_import_batch`, `queue.event_outbox`), and Workflow steps (`workflow.sales_report`) with `tracing.enterSpan` and structured JSON logs without leaking secrets, PII, or raw row payloads.
   - Verified live tool-call traces (`22 Spans` in `trace.png`), custom spans (`neon.forTenant OK`, `hyperdrive_connect OK`, `UserState.jsrpc` in `trace-spans.png`), and Worker metrics (`397` invocations, `689` subrequests, `0` errors in `metrics.png`).

4. **Architecture Boundary Enforcement & CI (`ARCHITECTURE.md`, `scripts/check-architecture.sh`):**
   - Enforces `4` rules: (1) single Postgres/RLS entry point in `src/db.ts`, (2) single `org:` KV/DO prefix source in `src/tenant.ts`, (3) scoped env secret reads + zero hardcoded secrets (`src/security.ts`), (4) widget/server import isolation + no `orgId`/`userId` in tool `inputSchema`.
   - **Deliberate failing import proof** (temporarily adding `import { Client } from "pg";` to `src/index.ts` line 2 before reverting):

```text
FAIL [Rule 1 (Single DB Module)] src/index.ts:2 -> Direct pg driver / transaction / set_config outside src/db.ts (import { Client } from "pg";)
Architecture check FAILED with 1 violation(s).
```

   - Passing output after revert: `PASS: All ARCHITECTURE.md boundary rules verified across src/ and widgets/.`
   - Automated on every push/PR in `.github/workflows/step-17-ci.yml` (`typecheck`, `check-architecture.sh`, `npm test`), verified passing in `45s` on GitHub Actions (`Step 17 Testing, Evals & Architecture CI #1`, `ci.png`).

### Done by Hand or Skipped
- **Automated live `ANTHROPIC_API_KEY` run of `npm run evals`:** Skipped due to no prepaid API credits (Zero-Cost Workflow); replaced with `npm run evals -- --dry-run` plus full manual `E01`–`E30` passes in both Claude (`claude.ai`) and ChatGPT (`evals/results.md`). Cannot assert live Anthropic Messages API latency metrics, though live tool/widget routing in Claude and ChatGPT is directly verified.

### Reflection
- **What I learned:** Passing unit tests alone doesn't prove an MCP server works — runtime Vitest tests (`@cloudflare/vitest-plugin`) and `check-architecture.sh` protect code boundaries, the 30-prompt evals prove Claude and ChatGPT actually pick the right tools and widgets, and Cloudflare traces, custom spans, and metrics show every request in production (`397` invocations, `0` errors).
- **What was hard and how I got past it:** Moving Step 17 onto a new free Cloudflare account (to avoid hitting the 10-Hyperdrive cap and keep Steps 12–16 untouched while ungraded), running all 30 eval prompts manually across both Claude and ChatGPT without paid API credits, and realizing why the sales chart looked empty at first (`0` orders until new orders existed) and why dummy IDs like `ORD-1001` or `evt_thresh_1` return expected `Not found` responses while still passing the tool-choice eval.
- **What I will learn next on my own:** How to separate staging and production environments with manual approval gates and rollback playbooks in GitHub Actions for Step 18, and how Cloudflare Hyperdrive handles transient socket reconnects on idle Neon branches.
