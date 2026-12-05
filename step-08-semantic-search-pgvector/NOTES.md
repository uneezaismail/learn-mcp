https://learn-mcp-step-08.uneezaismail.workers.dev/mcp

# Step 08: Search by Meaning with pgvector — Notes

## Stack & Bindings Summary
- **Live MCP URL:** `https://learn-mcp-step-08.uneezaismail.workers.dev/mcp`
- **MCP Runtime:** `@modelcontextprotocol/server` v2.4.0 (`McpServer`) with module-level `createMcpHandler` (`agents` v0.34.1) and `AsyncLocalStorage` per-request tenant context.
- **Validation & DB Driver:** `zod/v4` (`inputSchema: z.object(...)`), Node `pg` (`Client` over Cloudflare Hyperdrive `d828c6516fd444898df3d325806da6fa` shared + `4f79086a04b0437485fcb546adc87398` enterprise, caching disabled, zero DB connection string secret on the Worker).
- **Auth & Isolation:** Better Auth (OAuth 2.1 + CIMD + DCR + Organization + `@better-auth/sso`) on D1 `learn-mcp-step-08-auth`, plus dedicated Step 08 Workers KV `TENANT_KV` (`dc954ee0659346f8befc595ac2397c00`).

## Retrieval Model & Schema Design
- **Model:** Cloudflare Workers AI `@cf/baai/bge-m3` (**1,024 dimensions**, cosine similarity `<=>`) via the Worker `AI` binding.
- **Fail-loud dimension guard:** `embedTexts()` and `formatPgVector()` in `src/embeddings.ts` assert length `=== 1024` before formatting `pgvector` literals or writing to Neon.
- **Deterministic test embedder (`USE_TEST_EMBEDDER=1`):** Produces L2-normalized `1,024`-dimension vectors offline without Workers AI network calls so `vitest run` (`workerd`) and `npm run eval:retrieval` run deterministically. In production on Cloudflare Workers, `USE_TEST_EMBEDDER` is unset so live calls use `env.AI.run("@cf/baai/bge-m3", ...)`.
- **Two-company isolation & RLS:**
  - Migration `db/migrations/009_pgvector_policies.sql` enables `pgvector`, adds `public.policy_documents` and `public.policy_passages (embedding vector(1024))`, adds `description` + `description_embedding vector(1024)` on `public.products`, creates HNSW cosine indexes (`vector_cosine_ops`), revokes `TRUNCATE` from `app_connector`, and enables `FORCE ROW LEVEL SECURITY` with `org_id = NULLIF(current_setting('app.tenant_id', true), '')`.
  - Company 1 (`STANDARD_COMPANY_POLICIES`, 15% introductory discount) and Company 2 (`STRICT_COMPANY_POLICIES`, 10% introductory discount) return strictly tenant-scoped policy passages and product matches.

## Retrieval Evaluation Results (`npm run eval:retrieval`)
Tested across **15 queries** (`evals/retrieval.json`: 6 Standard company queries, 6 Strict company queries, and 3 hybrid product queries) using `USE_TEST_EMBEDDER=1` with similarity thresholds **`0.45`** (policies) and **`0.38`** (products):

| Metric | Result | Notes |
| --- | --- | --- |
| **Policy Similarity Threshold** | `0.45` | Rejects unrelated questions instead of guessing |
| **Found in top 3 (policy questions)** | `10 / 10` | All paraphrased discount, return, and credit-term queries matched exact `documentId:lineNo` (`topSim`: `0.526` – `0.980`) |
| **Correct abstentions** | `2 / 2` | Off-topic questions (`std-q6-abstain`: `topSim=0.051`, `strict-q6-abstain`: `topSim=0.020`) abstained cleanly |
| **Product hybrid hits** | `3 / 3` | Semantic (`"keeping vaccines cold"` -> `prod_coldbox`, `0.955`) and exact SKU (`"prod_rice"`, `"prod_coldbox"`, `0.990`) matched |

**Why `0.45`:** Across the evaluation set, the weakest relevant paraphrased match scored `0.526` (`std-q4`), while uncovered off-topic questions scored `0.020`–`0.051`. Placing the threshold at `0.45` sits cleanly in the middle—preserving `10/10` recall on paraphrased policy questions while forcing honest abstention when policies do not cover a topic.

## `EXPLAIN (ANALYZE, COSTS)` & When HNSW Matters
Migration `009_pgvector_policies.sql` creates `idx_policy_passages_embedding_hnsw` and `idx_products_desc_embedding_hnsw` (`USING hnsw (... vector_cosine_ops)`). Earlier `EXPLAIN (ANALYZE, COSTS)` captured on Neon branch `step-08` for `org_demo_stockroom` (~8 passages):

```text
Limit  (cost=11.31..11.32 rows=3 width=44) (actual time=0.075..0.076 rows=3.00 loops=1)
  Buffers: shared hit=23
  ->  Sort  (cost=11.31..11.32 rows=3 width=44) (actual time=0.074..0.074 rows=3.00 loops=1)
        Sort Key: ((embedding <=> '[...]'::vector))
        Sort Method: top-N heapsort  Memory: 25kB
        ->  Bitmap Heap Scan on policy_passages p  (cost=4.17..11.29 rows=3 width=44) (actual time=0.032..0.056 rows=8.00 loops=1)
              Recheck Cond: (org_id = 'org_demo_stockroom'::text)
              ->  Bitmap Index Scan on policy_passages_pkey  (cost=0.00..4.17 rows=3 width=0)
Planning Time: 3.095 ms
Execution Time: 0.131 ms
```

**Why Postgres skipped HNSW at small scale and when it uses it:** With only ~8 passages per company fitting in a single heap block, an exact `Bitmap Index Scan` + in-memory `top-N heapsort` finishes in `~0.13 ms`, cheaper than traversing an HNSW graph. Once a tenant's corpus grows into thousands of passages or SKUs, linear `O(N)` distance computation slows down and Postgres uses the HNSW index (`O(log N)` approximate nearest-neighbor) with an index filter.

## Storage & Workers AI Cost Estimate (per 1,000 Passages)
- **pgvector storage on Neon:** Each `vector(1024)` takes `1024 × 4 bytes = 4,096 bytes (~4 KB)`, or **~4 MB per 1,000 passages** raw. Including passage text, primary keys, and HNSW graph overhead (`~1.5×–2×` vector size), 1,000 passages use roughly **~10–15 MB**, fitting comfortably within Neon's 512 MB Free tier.
- **Workers AI (`@cf/baai/bge-m3`) cost:** At ~150 tokens per policy passage, indexing 1,000 passages consumes ~150,000 tokens (under Workers AI's \$0.012 / 1M tokens rate, roughly **~\$0.0018** one-time, within Cloudflare's daily 10,000 free Neurons allowance). Runtime query embedding (~15 tokens/query) is ~\$0.00018 per 1,000 searches.

## Verification, CI & Client Testing
- **GitHub Actions CI ([.github/workflows/step-08-ci.yml](../.github/workflows/step-08-ci.yml)):** Runs `npm ci`, `npm run typecheck`, and `npm test` (`vitest run` in `workerd` with `remoteBindings: false` + `npm run eval:retrieval` with `USE_TEST_EMBEDDER=1`), failing the build if `found-in-top-3`, `abstentions`, or `productHits` drops.
- **`npm run typecheck` (`wrangler types && tsc`):** Exited `0` with generated bindings for `AI`, `DB`, `TENANT_KV`, `HYPERDRIVE`, and `HYPERDRIVE_ENTERPRISE`.
- **`npm test` (`vitest run` in Cloudflare `workerd` + `npm run eval:retrieval`):**
  - `test/tenancy/isolation.spec.ts`: `6/6` passed (cross-tenant order/URI refusal, KV isolation, role demotion/removal, Query Check, and cross-tenant policy passage & product isolation).
  - `test/index.spec.ts`: `5/5` passed (`/health`, PRM, `401` on unauth `/mcp` & SSO, 1024-dim guard, `search_sales_policy` cite/abstain, `find_products` semantic + SKU, `add_policy_document` admin vs `403` member & 100-rule limit, and `009_pgvector_policies.sql` RLS/HNSW assertions).
  - `npm run eval:retrieval`: `10/10` policy hits, `2/2` abstentions, `3/3` hybrid product hits.
- **Live HTTP verification (`https://learn-mcp-step-08.uneezaismail.workers.dev`):**
  - `/health`: `200 OK` (`name: "learn-mcp-step-08"`, `semanticSearch` reports pgvector + `@cf/baai/bge-m3`).
  - `/.well-known/oauth-protected-resource/mcp?_t=123`: `200 OK` advertising `sales:read`, `sales:write`.
  - Unauthenticated `/mcp` and `/api/auth/sso/providers`: `401`.
  - `/login`, `/consent`, `/invitations`: `200 OK`.
- **Client screenshots:**
  - `chatgpt.png`, `chatgpt-2.png`: Verified live in ChatGPT on `learn-mcp-step-08` (Company 1: *Uneeza ismail's Company*, `org_174b7050db1c4a22`) — cited 15% introductory discount (`discount_policy.md:1`), matched `prod_coldbox` (*Insulated Cold-Chain Box 20L*, `85`) for keeping vaccines cold, and abstained cleanly on office Wi-Fi password (live `bge-m3` top similarity `0.3503 < 0.45`).
  - `chatgpt-3.png`, `chatgpt-4.png`: Verified live in ChatGPT on `learn-mcp-step-08` (Company 2: *Rayyan Khan's Company*, `org_8106ebb9e3674470`) — cited 10% maximum introductory discount (`discount_policy.md:1`), COD + Net-15 rule (`credit_terms.md:1`), and abstained cleanly on office Wi-Fi password (`0.3632 < 0.45`).
  - `claude.png`, `claude-2.png`: Company 1 (15% discount, `prod_coldbox`, Wi-Fi abstention) and Company 2 (10% strict discount, COD/Net-15 rule, Wi-Fi abstention) verified across tenants in Claude.

## Project Defence Video (Milestone 2: Steps 5–8)
_Pending: add your 5-minute YouTube/Loom walkthrough link here before tagging `step-08-done`._

## Reflection
- **What I learned:** Store 1,024-dimension `@cf/baai/bge-m3` embeddings in Neon `pgvector` inside the same Forced-RLS tenant tables so semantic search returns cited passages per company (`15%` vs `10%`), matches products by meaning (`prod_coldbox`), and abstains cleanly below the `0.45` threshold.
- **What was hard and how I got past it:** Setting up a deterministic test embedder (`USE_TEST_EMBEDDER=1`) so `workerd` and GitHub Actions CI run without network quota, and debugging why ChatGPT kept returning Company 1's `15%` rule until we saw it was routing tool calls to an active `step-09` connector instead of `learn-mcp-step-08`.
- **What I will learn next on my own:** How React widgets built with MCP Apps in Step 09 turn structured tool results like these into interactive, intent-driven interfaces inside Claude and ChatGPT.
