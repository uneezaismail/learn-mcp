https://learn-mcp-step-03.uneezaismail.workers.dev/mcp

# Step 03: Resources and Prompts — Notes

- **Live MCP URL:** `https://learn-mcp-step-03.uneezaismail.workers.dev/mcp`
- **Health Check URL:** `https://learn-mcp-step-03.uneezaismail.workers.dev/health`
- **Worker Name:** `learn-mcp-step-03` (`compatibility_date: 2026-12-05`, no `nodejs_compat` flag, TypeScript 7 `noEmit`, dedicated KV `NOTES` binding `45e38f8922e34847bf5c41fe417b8f20`)
- **Done when:** Each note is exposed as a `note://{id}` resource, `summarize_notes` works as a prompt, `mcpHandler.notify.resourcesChanged()` fires on note creation/deletion, and all tools continue to work in Claude and ChatGPT.

## How the Three Primitives Fit Here

| Primitive | Who picks it | What it exposes here | Why it belongs there |
| --- | --- | --- | --- |
| **Tools** | Model | `list_notes`, `get_note`, `create_note`, `delete_note` | Creating/deleting changes KV state, and tools let the model read notes on clients without resource/prompt UI. |
| **Resources** | App or user | `note://{id}` (`notes_resource`) | Each note has a stable URI and read-only markdown content that a user or host can attach directly to context. |
| **Prompts** | User | `summarize_notes` (optional `tag`) | A ready-made user-selected starting message asking the assistant to summarize stored notes. |

- **What should move later:** `summarize_notes` works as a prompt here, but should move to a **Skill over MCP (`skill://`)** in Step 10 so the model can load the procedure on its own instead of waiting for a user to pick a slash prompt.
- **Why prompts are rarely used today vs Skills:** Prompts require the user to manually choose them from a menu, and client support varies. A skill (`skill://`) travels as a resource that the model discovers and loads when the user's request matches, so it works more reliably across clients.
- **List-changed notifications (`mcpHandler.notify.resourcesChanged()`):** When `create_note` or `delete_note` updates KV, `mcpHandler.notify.resourcesChanged()` publishes `notifications/resources/list_changed`. Because `subscriptions/listen` streams live in memory on a specific Worker instance, only clients with an open stream on that same handler instance receive the push (and a short `ttlMs: 0` keeps list calls fresh anyway), which is expected for this stateless step.

## How to Run, Check & Deploy

```bash
cd step-03-resources-and-prompts
npm install
npm run typecheck   # wrangler types && tsc (TypeScript 7, noEmit)
npm test            # Vitest + @cloudflare/vitest-plugin (5/5 tests in workerd with isolated KV binding)
npm run dev         # Local Worker at http://localhost:8787/mcp
npm run deploy      # Deploy to https://learn-mcp-step-03.uneezaismail.workers.dev/mcp
```

- **Local runtime checks (`workerd`):** `npm run typecheck` passed and `5/5` tests passed in `workerd` against the local `NOTES` KV binding (`45e38f8922e34847bf5c41fe417b8f20`), covering `/health`, `server/discover` (`resources.listChanged: true`), `resources/templates/list` + `resources/list` + `resources/read` + missing-resource error, `prompts/list` + `prompts/get`, and 20 concurrent `create_note` calls.
- **Live deployed checks:** Verified `GET /health` (`200 OK`) and `POST /mcp` (`tools/list`, `resources/templates/list`, `prompts/list` all returning `200 OK` over the `2026-07-28` MCP spec).

## Client Support & Testing in Claude, ChatGPT & MCP Inspector

- **Claude (`claude.png`, `claude-2.png`, `claude-3.png`):** Connected `learn-mcp-step-03`, created `"Product Roadmap"` (`claude-2.png`, `claude-3.png`), and tested asking Claude to run `summarize_notes` (`claude.png`). Because the model cannot invoke user-controlled MCP prompts directly, Claude cleanly fell back to listing and summarizing the notes using the server's tools.
- **ChatGPT (`chatgpt.png`):** Connected `learn-mcp-step-03` as a custom MCP server. ChatGPT currently surfaces MCP **tools** directly in chat while MCP **resources** and **prompts** do not yet have native attach/slash-menu UI in the web connector, so ChatGPT used `list_notes` / `get_note` to retrieve the stored notes.
- **MCP Inspector (`inspector-resources.png`, `inspector-prompts.png`):** Connected live `https://learn-mcp-step-03.uneezaismail.workers.dev/mcp` over Streamable HTTP, created note `note_1796467791355_560d24b6` (`"Product Roadmap"`), read it back as a `note://{id}` resource (`resources/read` `text/markdown`, `inspector-resources.png`), and verified `prompts/get` for `summarize_notes` with `tag: "roadmap"` (`inspector-prompts.png`).

## Reflection

- **What I learned:** Tools are chosen by the model, resources are attached by the host or user, and prompts are picked by the user—so keeping tool fallbacks alongside resources and prompts makes the server work even when a client hides prompt or resource menus.
- **What was hard and how I got past it:** Getting `resources/read` and `mcpHandler.notify.resourcesChanged()` working cleanly under the `2026-07-28` spec inside `workerd`, including encoding URI parameters with the `=?base64?...?=` `Mcp-Name` header format and using `ResourceNotFoundError` for missing `note://{id}` reads; testing the full create-list-read-delete flow in `@cloudflare/vitest-plugin` verified everything end to end.
- **What I will learn next on my own:** Read [20.11 How does a skill travel with the connector?](https://agentfactory.panaversity.org/building-ai-workers/mcp-apps/skills-that-travel-with-the-server/) and [MCP: Resources](https://modelcontextprotocol.io/specification/2026-07-28/server/resources) to see how Step 10 builds skills on top of resources.
