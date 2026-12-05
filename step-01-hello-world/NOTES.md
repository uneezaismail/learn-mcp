https://learn-mcp-step-01.uneezaismail.workers.dev/mcp

# Step 01: Hello World — Notes

- **Live MCP URL:** `https://learn-mcp-step-01.uneezaismail.workers.dev/mcp`
- **Health Check URL:** `https://learn-mcp-step-01.uneezaismail.workers.dev/health`
- **Worker Name:** `learn-mcp-step-01` (`compatibility_date: 2026-12-05`, no `nodejs_compat` flag, TypeScript 7 `noEmit`)
- **Done when:** Both `greet` and `get_time` tools work over `/mcp` in Claude and ChatGPT, and concurrent requests do not mix data.

## How I Built It (In My Own Words)

- **Stateless server setup (`src/index.ts`):** I created `createMcpHandler` once at the top level (`agents/mcp/server` with `@modelcontextprotocol/server`), and passed it a `createServer()` factory that builds a fresh `McpServer` for every incoming request. Because no request data is stored at module level, different users' requests never mix.
- **Tools (`readOnlyHint: true`):**
  - `greet`: Takes a `name` (1 to 100 characters, validated with Zod 4) and returns a greeting message along with `structuredContent`.
  - `get_time`: Takes an optional IANA `timezone` (defaults to `UTC`) and formats the current time with `Intl.DateTimeFormat`. If someone passes an invalid timezone, it returns a clear `isError: true` message instead of crashing.

## How to Run, Check & Deploy

```bash
cd step-01-hello-world
npm install
npm run typecheck   # wrangler types && tsc (TypeScript 7, noEmit)
npm test            # Vitest + @cloudflare/vitest-plugin (4/4 tests in workerd, incl. 20 concurrent greet calls)
npm run dev         # Local Worker at http://localhost:8787/mcp (inspect with npx @modelcontextprotocol/inspector)
npm run deploy      # Deploy to https://learn-mcp-step-01.uneezaismail.workers.dev/mcp
```

## Testing in Claude and ChatGPT

- **Claude (`claude.png`, `claude-2.png`):** Added `https://learn-mcp-step-01.uneezaismail.workers.dev/mcp` as a custom connector, approved the tool prompt (`claude-2.png`), and tested `greet` returning `"Hello, Uneeza! Welcome to learn-mcp."` (`claude.png`).
- **ChatGPT (`chatgpt.png`):** Connected the same `/mcp` URL as a custom MCP server (No Auth) and verified `greet` returning a greeting for `Uneeza`.

## Reflection

- **What I learned:** Creating `createMcpHandler` once at the top level while building a new `McpServer` inside the factory for every request keeps user calls separate on a stateless Worker.
- **What was hard and how I got past it:** Using the newer `@modelcontextprotocol/server` v2 package with Zod 4 schemas and TypeScript 7 (without `nodejs_compat`) took careful checks because many older guides still show `McpAgent` or SDK v1; running `typecheck` and the 20-concurrent `greet` test in `workerd` proved everything worked cleanly.
- **What I will learn next on my own:** Read [17.2 How does the model pick the right tool?](https://agentfactory.panaversity.org/building-ai-workers/connectors-and-mcp/a-tool-is-its-description/) and [MCP: Tools](https://modelcontextprotocol.io/specification/2026-07-28/server/tools) before building Step 02.
