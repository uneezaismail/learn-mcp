# Release, Gradual Rollout & Rollback Guide — Step 18 (`learn-mcp-step-18`)

Production deployment runbook for Stockroom's remote MCP server on Cloudflare Workers (`staging` -> `production`).

---

## 1. Environments & Isolation

| Environment | Worker Name | URL | D1 Database | Neon Branch (`Hyperdrive`) |
| --- | --- | --- | --- | --- |
| **Local Dev** | `learn-mcp-step-18` | `http://localhost:8787/mcp` | Local Miniflare D1 | Local `.dev.vars` (`step-18-staging`) |
| **Staging** | `learn-mcp-step-18-staging` | `https://learn-mcp-step-18-staging.uneezaismailmcp.workers.dev/mcp` | `learn-mcp-step-18-staging-auth` | `step-18-staging` (`shared` + `enterprise`) |
| **Production** | `learn-mcp-step-18` | `https://learn-mcp-step-18.uneezaismailmcp.workers.dev/mcp` | `learn-mcp-step-18-auth` | `step-18` (`shared` + `enterprise`) |

- **Secrets isolation:** `BETTER_AUTH_SECRET` and `REQUEST_STATE_SECRET` are provisioned per environment via `wrangler secret put ... --env <staging|production>`, never committed to Git.
- **Database isolation:** Staging and production use separate Cloudflare D1 databases, KV namespaces, Queues + DLQs, Workflows, Hyperdrive configs, and Neon branches (`step-18-staging` vs `step-18`), so staging traffic never touches production tenant rows or settings.

---

## 2. Pre-Release Checklist

- [ ] Bump `APP_VERSION` in `wrangler.jsonc` (`env.staging` -> test -> `env.production`) and update Changelog below.
- [ ] All checks pass locally & in CI (`.github/workflows/step-18-ci-cd.yml`):
  - `npm run typecheck`
  - `bash scripts/check-architecture.sh`
  - `npm test` (unit + integration + cross-tenant isolation + security + retrieval + evals `--dry-run`)
- [ ] Any new SQL migrations (`db/migrations/*.sql`) applied first to `step-18-staging` and verified with `npm run db:verify-rls`, then applied to `step-18` before promoting code.
- [ ] Staging deploy promotes the exact `src/generated/` bundle artifact built and SHA-256 checksummed in CI `verify` (`deploy:staging:ci` -> `deploy:production:ci`, never rebuilt per environment).
- [ ] CI `deploy-staging` verifies live 16-table Neon RLS via `STAGING_DATABASE_URL` (`npm run db:verify-rls`), plus the eval gate: automated `npm run evals` when `ANTHROPIC_API_KEY` is configured, or under the [Quratulain Zero-Cost AI Workflow](../docs/quratulain-zero-cost-ai-workflow.md) exception (`ZERO_COST_MANUAL_EVAL_APPROVED=true`), `npm run evals -- --dry-run` + `npm run verify:ci-gates` alongside mandatory GitHub Environment **`production`** Required Reviewer approval (so production never auto-deploys when live API evals are skipped).
- [ ] Approval granted in GitHub Environment **`production`**.

---

## 3. Gradual Rollout & Safe Release Commands

```bash
# 1. Build widgets/skills and upload a new candidate version to production (0% traffic initially)
npm run versions:upload:production

# 2. List recent uploaded/deployed versions & percentages
npx wrangler versions list --env production

# 3. Split traffic gradually (e.g. 10% canary -> 100%)
npx wrangler versions deploy <VERSION_ID>@10 --env production --yes
# After checking metrics/logs/traces:
npx wrangler versions deploy <VERSION_ID>@100 --env production --yes
```

*(For normal promoted CI deploys after approval, `npm run deploy:production` deploys 100% of the verified staging build.)*

---

## 4. Instant Rollback Procedure (`< 30 seconds`)

If error rate spikes, `5xx` errors appear, or a tool/widget breaks after release:

```bash
# 1. Inspect recent deployments / version IDs
npx wrangler deployments list --env production

# 2. Roll back immediately to the previous stable version (or specify target version ID)
npx wrangler rollback --env production --yes

# 3. Verify live /health reflects the rolled-back version & zero errors in Cloudflare Logs
curl -fsS https://learn-mcp-step-18.uneezaismailmcp.workers.dev/health
npm run tail:production
```

*(Note: Never run destructive schema drops on Neon without backward-compatible code already live across active Worker versions; database changes must remain additive across rollback windows.)*

---

## 5. Post-Release Observability Watch (First 60 Minutes)

Watch all three signals in Cloudflare Dashboard → **Workers & Pages → `learn-mcp-step-18`**:
1. **Metrics tab:** Confirm invocation count grows cleanly, **Errors** stay `0` (or match baseline expected `401` probe rejections), and **CPU Time** remains `< 50 ms`.
2. **Observability → Logs:** Filter `event = "mcp.tool.call"` with `outcome = "error"` or `"denied"`; ensure zero secrets or raw arguments appear.
3. **Observability → Traces:** Inspect `mcp.tool.*` and `neon.forTenant` spans; trigger rollback immediately if `neon.forTenant` latency spikes or Hyperdrive returns persistent connection errors.

---

## 6. Release Changelog

| Version | Environment | Date (UTC) | Summary |
| --- | --- | --- | --- |
| `1.0.0` | `staging`, `production` | `2026-12-06` | Initial Step 18 isolated staging + production deployments (`D1`, `KV`, `Queues`, `Workflow`, `Hyperdrive` on `step-18-staging` & `step-18` Neon branches). |
| `1.0.1` | `staging` -> `production` (practice rollback) | `2026-12-06` | Canary / practice release bump tested and rolled back cleanly to `1.0.0` via `wrangler rollback`. |
