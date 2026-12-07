https://learn-mcp-step-19.uneezaismailmcp.workers.dev/mcp

## Step 19 Summary: Generative UI — An Intent-Driven Sales Dashboard

### 1. What We Built (`learn-mcp-step-19`)
- **Composable Widget Library (`5` Standard MCP Apps Widgets via `widgets/shared/components.tsx`):**
  - `KpiCard` (`ui://stockroom/kpi-card.html`, `526.7 KiB`): Period revenue, prior-period delta, order/unit totals, AOV, `salesThreshold` attainment, run-rate forecast, plus a multi-store **Executive Operations Overview** mode (`Last Quarter`, `This Quarter`, `This Month`, `Year to Date` tabs).
  - `OrdersTable` (`ui://stockroom/orders-table.html`, `528.4 KiB`): Filterable, sortable, cursor-paginated Neon orders table + line-item drilldown (`get_order`) + CSV export.
  - `SalesChart` (`ui://stockroom/sales-chart.html`, `524.9 KiB`): Interactive bar chart (`By Month`, `By Product`, `By Customer`) matching company currency (`PKR`).
  - `OrderForm` (`ui://stockroom/order-form.html`, `526.3 KiB`): Multi-line new order entry form backed by company customers/products and server-verified `create_order` role checks.
  - `TaskStatus` (`ui://stockroom/task-status.html`, `529.6 KiB`): Durable Workflow report progress/confirm/cancel card extended to display Queue bulk CSV import batches (`list_recent_imports`).
- **Four-Store Dashboard Tools & Updated Playbook (`src/index.ts`, `skills/monthly-sales-review/SKILL.md`):**
  - Added `get_sales_kpis` (`KpiCard`), `get_dashboard_overview` (`KpiCard` across **Neon + UserState DO draft + Queues imports + Workflows reports**), and `list_recent_imports` (`TaskStatus`), bringing the server to `39` registered MCP tools with zero `orgId`/`userId` inputs in any tool schema.
  - Updated `src/auth.ts` so newly created companies receive realistic Q2–Q4 sample 3NF sales orders (`ORD-1004..ORD-1012`) alongside categories, customers, products, playbooks, and embeddings.
  - Propagated company `currency` (`PKR`) cleanly across all `5` widgets (`KpiCard`, `SalesChart`, `OrdersTable`, `OrderForm`, and `TaskStatus`).
- **Isolated Step 19 Infrastructure:** Dedicated Worker `learn-mcp-step-19`, D1 `learn-mcp-step-19-auth`, KV `learn-mcp-step-19-tenant-kv`, Queues/DLQs `learn-mcp-step-19-*`, Workflow `learn-mcp-step-19-generate-sales-report`, Neon branch `step-19`, and Hyperdrive configs with `caching.disabled: true`.

---

### 2. Live Cross-Client Verification & Eval Results
- **Claude (`claude.png`–`claude-8.png`, Dark Theme — `20/20` Live Prompts Verified):**
  - Intents 1–3 + extra interactive checks (`claude.png`–`claude-4.png`): rendered **`KpiCard`** (`Q3 2026`, `PKR 1,165.00`, `117%` target), **`SalesChart`** (`By Month`), **`OrdersTable`** (`ORD-1012`), **`TaskStatus`** (Queue imports), **Executive Overview**, **`OrderForm`**, and off-topic policy abstention.
  - Full 20-prompt eval pass (`claude-5.png`–`claude-8.png`): `D05` (`this_month` empty window), `D07`/`D08` (`By Product`/`By Customer`), `D10`/`D11` (`completed` + `cust_kf`), `D14`–`D16` (Workflow report `rpt_4db1a6b5609d4ed4` `100%` + `react_to_event` `rpt_5da415fc5215445a`), `D17` (`this_quarter` + `discount_policy`), `D19`/`D20` (tenant isolation + audit log + members) all passed live (`20/20`).
- **ChatGPT (`chatgpt.png`–`chatgpt-9.png`, Light Theme — `20/20` Live Prompts Verified):**
  - Intents 1–3 (`chatgpt.png`–`chatgpt-3.png`): matched **`KpiCard`**, **`SalesChart`**, **`OrdersTable`**, **`TaskStatus`**, and **Executive Overview**.
  - Extended pass (`chatgpt-4.png`–`chatgpt-9.png`): `D05` (`this_month` `PKR 0.00`), `D07`/`D17` (`By Product` + `this_quarter` + `discount_policy.md:1`), `D08` (`SalesChart` `By Customer`: Karachi Foods `PKR 1,407.00`, Lahore Mart `PKR 840.00`, Islamabad Traders `PKR 290.00` in `chatgpt-8.png`), `D10`/`D11` (`completed` + `cust_kf`), `D12` (`OrderForm`), `D14`–`D16` (`TaskStatus` `rpt_5da415fc5215445a` `100%` + `create_order` `ORD-MXD0CP8J-L9LD` -> `list_recent_events` `evt_f32c37ff04cc40c188` -> `react_to_event` `Reaction successful` in `chatgpt-9.png`), `D18` (`0.4764 < 0.48` abstention in `chatgpt-7.png`), and `D19`/`D20` (tenant isolation + audit log + redacted members in `chatgpt-6.png` / `chatgpt-7.png`) all passed live (`20/20`).
- **Automated Checks & 20-Prompt Dashboard Eval (`evals/dashboard-prompts.json`, `evals/dashboard-results.md`):**
  - `npm run typecheck`: `0` errors across backend and all 5 widgets.
  - `bash scripts/check-architecture.sh`: `PASS` across `src/` and `widgets/`.
  - `npm test`: `5 passed (5)` test files / `34 passed (34)` Vitest tests (including Step 19 multi-tenant KPI/overview/import isolation), `eval:retrieval` `10/10` / `2/2` abstentions / `3/3` product hits (`threshold: 0.48`), `evals -- --dry-run` (`30` prompts / `39` tools), `eval:dashboard -- --dry-run` (`20/20` prompts verified).
  - `npm run db:verify-rls`: `16` RLS tables passed as `app_connector` on both `shared (step-19)` and `enterprise (step-19)`.

---

### 3. Retrospective: Where Generative UI Helped vs. Where a Fixed UI Is Better
- **Where Generative UI worked well:**
  - *Ad-hoc manager questions:* Asking `"How did we do last quarter and what is our sales forecast?"` immediately paired **`KpiCard`** and **`SalesChart`** without forcing the user to click through tabs or filters first.
  - *Cross-store triage:* Combining **`OrdersTable`** with **`TaskStatus`** queue imports and the Durable Object draft let staff inspect pipeline bottlenecks across multiple systems in one conversation turn.
  - *Automatic host theming:* Standardized `@modelcontextprotocol/ext-apps` components (`WidgetShell`, `KpiGrid`, `PillTabs`) rendered natively in both Claude dark mode and ChatGPT light mode.
- **Where a Fixed UI is still better:**
  - *High-frequency transactional forms & bulk operations:* Repeated order entry (`OrderForm`), multi-row CSV reconciliation, and keyboard-heavy data entry still feel steadier in a dedicated full-screen page with persistent state rather than inside a conversational card that scrolls away as chat grows.
  - *Strict compliance workflows:* Multi-step approvals (`approve_report`) and destructive audit checks need deterministic layouts and explicit visual hierarchy rather than relying on model wording to pick which widgets appear together.

---

### Done by Hand or Skipped
- **Live Anthropic API eval (`ANTHROPIC_API_KEY`):** Skipped under [The Quratulain Zero-Cost AI Workflow](../docs/quratulain-zero-cost-ai-workflow.md); replaced by offline schema/widget verification (`eval:dashboard -- --dry-run`), optional live MCP RPC mode (`--live-mcp` when `EVAL_MCP_TOKEN` is set), and live passes in Claude (`claude.png`–`claude-8.png`, `20/20`) and ChatGPT (`chatgpt.png`–`chatgpt-9.png`, `20/20`).
- **Second-AI Review (`step-19-review.zip` — `0` Critical, `0` High, `3` Medium -> All Resolved):**
  - `M1` *(Data-derived forecast — Resolved)*: Replaced the fixed `+5%` closed-quarter multiplier in `src/db.ts` (`computePeriodForecast`) with historical QoQ trend growth (`0.5x` damped & bounded `[-25%, +25%]`, or `0%` flat baseline when prior quarter is empty) and added unit tests in `test/unit/core.spec.ts`.
  - `M2` *(Live eval scope — Resolved)*: Completed full `20/20` live eval passes across both clients (`Claude 20/20` in `claude.png`–`claude-8.png`, `ChatGPT 20/20` in `chatgpt.png`–`chatgpt-9.png`) and recorded exact evidence in `evals/dashboard-results.md`.
  - `M3` *(End-to-end MCP evaluator + `M3-A` fix — Resolved)*: Added `verifyLiveMcpEndToEnd()` into `scripts/eval-dashboard.mjs` with MCP `2026-07-28` `_meta` protocol/clientInfo metadata, RFC-2047 `encodeMcpName` `Mcp-Name` headers for `tools/call` and `resources/read`, live `structuredContent` validation across `17` read-only tools, and compiled HTML title checks across all `5` widgets.

### Reflection
- **What I learned:** Turning standalone tool widgets into a small library of 5 well-described MCP Apps (`KpiCard`, `OrdersTable`, `SalesChart`, `OrderForm`, `TaskStatus`) lets the model compose screens directly from user intent in both Claude and ChatGPT while the server keeps all calculations, permissions, and tenant scoping deterministic.
- **What was hard and how I got past it:** Catching subtle real-world bugs before testing — ensuring newly created Step 19 accounts seed Q2–Q4 sample orders, disabling Hyperdrive query caching explicitly, matching company currency (`PKR`) across all 5 widgets (`KpiCard`, `SalesChart`, `OrdersTable`, `OrderForm`, `TaskStatus`) without clipping labels, and keeping `widget/` browser imports strictly isolated under `ARCHITECTURE.md`.
- **What I will learn next on my own:** How to monetize and govern this MCP server in Step 20 using Stripe test-mode subscriptions, per-tenant usage limits, and MCP directory metadata.
