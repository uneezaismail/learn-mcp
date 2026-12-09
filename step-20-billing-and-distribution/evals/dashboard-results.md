# Step 20 Dashboard & Billing Evaluation Results

Offline schema validation and live cross-client verification against `https://learn-mcp-step-20.uneezaismailmcp.workers.dev/mcp` in **Claude** and **ChatGPT**.

- **Offline Validation:**
  - `npm run eval:dashboard -- --dry-run`: `20/20` dashboard prompts (`D01`–`D20`) validated against all `41` registered tools and `6` widget URIs (`kpi-card.html`, `sales-chart.html`, `orders-table.html`, `order-form.html`, `task-status.html`, `plan-status.html`).
  - `npm run evals -- --dry-run`: `30` core tool prompts (`T01`–`T30`) validated.
  - `npm run eval:retrieval`: `10/10` top-3 policy hits, `2/2` abstentions, `3/3` products.
- **Step 20 Live Billing & Quota Proof Screenshots (Captured on `learn-mcp-step-20`):**
  - **Claude (`claude.png`–`claude-6.png`):**
    - `claude.png`: `get_my_plan` (`PlanStatus` widget: **Starter Free**, `15/40` tool calls, `5/5` sales reports red bar) + `generate_sales_report` refused at Free limit (`Plan limit reached (Starter Free): used 5 of 5 monthly report runs.`) with external upgrade link.
    - `claude-2.png`: `upgrade_plan` created Stripe Test-Mode Checkout link outside chat while holding company on **Starter Free** until webhook delivery.
    - `claude-3.png`: `get_my_plan` after test-mode checkout + webhook showed **Growth Pro ($29/mo, Active)** (`15/2000` tool calls, `5/50` reports, `0/30` imports) and checked year-long report confirmation.
    - `claude-4.png`: 12-month sales report (`year: 2026`, `spanMonths: 12`) halted cleanly at the cost check before execution (`1 of your 50 monthly report runs` / `2%` of Growth Pro quota + one-time token awaiting `"confirm"`).
    - `claude-5.png`: User `"confirm"` launched & completed `Sales Report Task` (`rpt_b949c3a834264b0a`, `12 month(s)`, `100%`, `7` orders, `133` units, `PKR 2,537.00`).
    - `claude-6.png`: `get_report_status` displayed the completed 2026 report widget and quota consumption summary (`"That used 1 of your 50 monthly report runs."`).
  - **ChatGPT (`chatgpt.png`–`chatgpt-5.png`):**
    - `chatgpt.png` & `chatgpt-2.png`: `get_my_plan` (**Starter Free** `0/40`, `0/5`, `0/5`) followed by 5 accepted 3-month reports (`rpt_0373...`–`rpt_fe23...`) and attempt #6 rejected with `Plan limit reached (Starter Free)`.
    - `chatgpt-3.png` & `chatgpt-4.png`: Verified **Starter Free** `15/40` tool calls, `5/5` reports red bar, and `Blocked by plan limit`.
    - `chatgpt-5.png`: Verified live upgrade to **Growth Pro ($29/mo, Active)** (`15/2000`, `5/50`, `0/30`) after Stripe test-mode webhook.

> **Inherited Step 19 Dashboard Baseline (`D01`–`D20`):** The 20-prompt generative-UI dashboard suite (`D01`–`D20`) was executed live in Step 19 across `KpiCard`, `SalesChart`, `OrdersTable`, `OrderForm`, and `TaskStatus`, and verified offline in Step 20 via `npm run eval:dashboard -- --dry-run` (`20/20`).

| ID | Persona | Expected Tool(s) | Expected Widget(s) | Step 20 Verification Status |
| --- | --- | --- | --- | --- |
| D01 | sales_manager | `get_sales_kpis` | `KpiCard` | Offline schema PASS; Step 19 baseline PASS |
| D02 | sales_manager | `get_sales_kpis`, `get_sales_summary`, `list_orders` | `KpiCard`, `SalesChart`, `OrdersTable` | Offline schema PASS; Step 19 baseline PASS |
| D03 | sales_manager | `get_dashboard_overview` | `KpiCard` (Executive) | Offline schema PASS; Step 19 baseline PASS |
| D04 | sales_staff | `get_sales_kpis` | `KpiCard` | Offline schema PASS; Step 19 baseline PASS |
| D05 | sales_staff | `get_sales_kpis` | `KpiCard` | Offline schema PASS; Step 19 baseline PASS |
| D06 | sales_staff | `get_sales_summary` | `SalesChart` | Offline schema PASS; Step 19 baseline PASS |
| D07 | sales_staff | `get_sales_summary` | `SalesChart` | Offline schema PASS; Step 19 baseline PASS |
| D08 | sales_manager | `get_sales_summary` | `SalesChart` | Offline schema PASS; Step 19 baseline PASS |
| D09 | sales_staff | `list_orders` | `OrdersTable` | Offline schema PASS; Step 19 baseline PASS |
| D10 | sales_manager | `list_orders` | `OrdersTable` | Offline schema PASS; Step 19 baseline PASS |
| D11 | sales_staff | `list_orders` | `OrdersTable` | Offline schema PASS; Step 19 baseline PASS |
| D12 | sales_staff | `open_order_form` | `OrderForm` | Offline schema PASS; Step 19 baseline PASS |
| D13 | sales_staff | `list_recent_imports`, `view_draft` | `TaskStatus` | Offline schema PASS; Step 19 baseline PASS |
| D14 | sales_manager | `list_recent_imports` | `TaskStatus` | Offline schema PASS; Step 19 baseline PASS |
| D15 | sales_manager | `generate_sales_report` | `TaskStatus` | Live PASS in ChatGPT (`chatgpt-2.png`, `5/5` quota) & Claude (`claude.png`, `claude-3.png`–`claude-6.png`: 12-month cost confirmation + completed `rpt_b949c3a834264b0a`) |
| D16 | sales_manager | `react_to_event` | `TaskStatus` | Offline schema PASS; Step 19 baseline PASS |
| D17 | sales_staff | `get_sales_kpis`, `get_sales_summary`, `search_sales_policy` | `KpiCard`, `SalesChart` | Offline schema PASS; Step 19 baseline PASS |
| D18 | sales_staff | `search_sales_policy` | `—` (abstain) | Offline schema + retrieval PASS (`2/2`); Step 19 baseline PASS |
| D19 | sales_manager | `get_sales_kpis` | `KpiCard` (caller tenant only) | Offline schema + Vitest tenant isolation PASS |
| D20 | sales_manager | `get_audit_log`, `list_company_members` | `—` | Offline schema PASS; Step 19 baseline PASS |
