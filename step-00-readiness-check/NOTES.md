# Step 00: Readiness Check — Notes

- **Fork (`origin`):** `https://github.com/uneezaismail/learn-mcp.git`
- **Upstream (`upstream`):** `https://github.com/panaversity/learn-mcp.git`
- **Done when:** My fork is set up locally in GitHub Desktop with my tool versions verified (`Node >= 24.22.1`), all 7 readiness checks are passed, and my own reflection is recorded.

## Tool Versions

| Tool | Version | Notes |
| --- | --- | --- |
| `node` | `v26.14.0` | Upgraded from `v24.18.0` to meet the `24.22.1+` requirement for MCP Inspector |
| `npm` | `11.21.3` | Bundled with Node `v26.14.0` |
| `git` | `git version 2.55.0.windows.4` | Verified `origin` and `upstream` remotes |
| `wrangler` | `4.171.0` | Verified locally in `step-01-hello-world` |

## The Seven Readiness Checks

| Check | Passed? | What I read |
| --- | --- | --- |
| 1. Git and GitHub | Yes | Passed on first try; reviewed [SUBMITTING.md](../SUBMITTING.md) and GitHub Desktop diff, commit, tag (`step-00-done`), and push workflow |
| 2. The terminal | Yes (on retry) | Reviewed Step 00 Check 2; initially saw Node `v24.18.0` (below `24.22.1+`), upgraded to `v26.14.0`, and verified `node`, `npm`, `git`, and `wrangler` |
| 3. Reading TypeScript | Yes | Passed on first try; traced `checkStock` (Zod `.int()` before `fetch`, `await`, and `res.ok` for `404`) |
| 4. HTTP, JSON and APIs | Yes | Reviewed Step 00 Check 4; ran `curl.exe -i https://api.github.com/repos/panaversity/learn-mcp` on Windows PowerShell (`200 OK`, `content-type`, `"default_branch": "main"`) |
| 5. SQL basics | Yes | Passed on first try; traced `JOIN` + `WHERE o.total > 100` + `GROUP BY` (`Karachi Foods \| 500`) |
| 6. Keeping secrets safe | Yes | Passed on first try; checked `.gitignore` (`.dev.vars`), `wrangler secret put`, and rotating leaked keys first |
| 7. Working with Claude in a Claude project | Yes | Passed on first try; reviewed `AGENTS.md`, `CLAUDE.md`, never-commit-or-push boundary, and `.claude/skills/` |

## Reflection

- **What I learned:** A prompt rule is not a real permission, and on Windows PowerShell `curl` aliases `Invoke-WebRequest`, so `curl.exe` is needed to inspect raw HTTP status codes, headers, and JSON bodies.
- **What was hard and how I got past it:** My initial check showed Node `v24.18.0` (below the `24.22.1+` requirement for MCP Inspector) and `winget upgrade OpenJS.NodeJS.LTS` did not match the existing install, so I upgraded Node to `v26.14.0` and re-verified `node`, `npm`, and `wrangler` in a fresh PowerShell window.
- **What I will learn next on my own:** Read [17.4 What if a different copy answers the next call?](https://agentfactory.panaversity.org/building-ai-workers/connectors-and-mcp/stateless-servers/) and [Field guide F2, The MCP Inspector](https://agentfactory.panaversity.org/building-ai-workers/connectors-and-mcp/field-guide-connectors/#f2-the-mcp-inspector) before finalizing Step 01.
