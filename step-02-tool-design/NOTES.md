https://learn-mcp-step-02.uneezaismail.workers.dev/mcp

# Step 02: Designing Good Tools — Notes

- **Live MCP URL:** `https://learn-mcp-step-02.uneezaismail.workers.dev/mcp`
- **Health Check URL:** `https://learn-mcp-step-02.uneezaismail.workers.dev/health`
- **Worker Name:** `learn-mcp-step-02` (`compatibility_date: 2026-12-05`, no `nodejs_compat` flag, TypeScript 7 `noEmit`, Workers KV `NOTES` binding `ce1ad881dae9421ea33cf8feb1126e8c`)
- **Done when:** All four notes tools (`list_notes`, `get_note`, `create_note`, `delete_note`) store data in Workers KV instead of memory, return clear errors and structured outputs, and are picked reliably in Claude and ChatGPT.

## How I Built It

- **Workers KV instead of memory (`src/index.ts`):** Cloudflare can run multiple copies of a Worker at once, so storing notes in a module-level `Map` would lose or split notes between calls. I bound a Cloudflare Workers KV namespace (`NOTES`) so every copy reads and writes the same store, and used `AsyncLocalStorage` so the module-level `createMcpHandler` passes each request's `env` cleanly without keeping request state in module scope.
- **Four focused tools (`z.object(...)` schemas + `outputSchema`):**
  - `list_notes` (`readOnlyHint: true`): Lists note IDs, titles, and timestamps (`limit` 1–50, default 20) so the model does not load full note bodies at once.
  - `get_note` (`readOnlyHint: true`): Fetches one note by exact `id` and labels the text clearly as user data (not instructions). If the note is missing, it returns `isError: true` telling the model to call `list_notes`.
  - `create_note` (`readOnlyHint: false`, `destructiveHint: false`): Validates trimmed `title` (1–200 chars) and `content` (1–10,000 chars) with Zod 4 and saves the note in KV.
  - `delete_note` (`readOnlyHint: false`, `destructiveHint: true`): Removes a note from KV and lets Claude/ChatGPT show a confirmation prompt before deleting.
- **Good vs bad tool comparison:** [src/bad-tool-comparison.ts](src/bad-tool-comparison.ts) and [TOOL-DESIGN-COMPARISON.md](TOOL-DESIGN-COMPARISON.md) show a deliberately weak `do_note` tool (`z.any()`, vague description, no hints, throws errors) beside the four focused tools.

## How to Run, Check & Deploy

```bash
cd step-02-tool-design
npm install
npm run typecheck   # wrangler types && tsc (TypeScript 7, noEmit)
npm test            # Vitest + @cloudflare/vitest-plugin (4/4 tests in workerd with isolated KV binding)
npm run dev         # Local Worker at http://localhost:8787/mcp
npm run deploy      # Deploy to https://learn-mcp-step-02.uneezaismail.workers.dev/mcp
```

- **Local runtime checks (`workerd`):** `npm run typecheck` passed and `4/4` tests passed in `workerd` against the local KV binding (`NOTES`), testing `/health`, `tools/list` annotations, full CRUD + missing-note recovery, and 20 concurrent `create_note` calls.
- **Live deployed checks:** Verified `GET /health` (`200 OK`, `store: "Workers KV (NOTES)"`) and `POST /mcp` (`tools/list` returning all 4 tools over the `2026-07-28` MCP spec).

## Testing in Claude and ChatGPT

- **Claude (`claude.png`, `claude-2.png`, `claude-3.png`, `claude-4.png`):** Connected `learn-mcp-step-02`, approved `create_note` (`claude-2.png`), created `"Meeting Agenda"` (`claude-3.png`), listed stored notes from KV (`claude.png`), and deleted the note (`claude-4.png`).
- **ChatGPT (`chatgpt.png`):** Connected `learn-mcp-step-02` as a custom MCP server and verified `create_note` saving `"Meeting Agenda"` (`Discuss Q4 roadmap`) to KV.

## Reflection

- **What I learned:** Splitting actions into focused tools (`list_notes`, `get_note`, `create_note`, `delete_note`) with clear descriptions, `readOnlyHint` / `destructiveHint` annotations, and `isError: true` recovery messages helps the model pick the right tool and lets hosts prompt before deleting.
- **What was hard and how I got past it:** Passing the Workers KV binding (`env.NOTES`) into a module-level `createMcpHandler` without storing request state in module scope, and testing real KV behavior instead of an in-memory `Map`; using `AsyncLocalStorage` per request and running Vitest in `workerd` with `@cloudflare/vitest-plugin` solved both cleanly.
- **What I will learn next on my own:** Read [17.7 What if a record tells the AI what to do?](https://agentfactory.panaversity.org/building-ai-workers/connectors-and-mcp/untrusted-output/) and [MCP: Tools](https://modelcontextprotocol.io/specification/2026-07-28/server/tools) before starting Step 03.
