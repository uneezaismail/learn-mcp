# Cross-Client Manual Test Plan — Step 18 (`learn-mcp-step-18`)

Run this checklist before tagging production releases. Because `claude.ai`, **Claude Desktop**, and **ChatGPT** differ in widget rendering, OAuth UI, confirmation prompts, Skills, Tasks, and Events support, every check is tracked separately per host.

- **Staging URL:** `https://learn-mcp-step-18-staging.uneezaismailmcp.workers.dev/mcp`
- **Production URL:** `https://learn-mcp-step-18.uneezaismailmcp.workers.dev/mcp`

---

## 1. Environment & OAuth Onboarding

| Check | `claude.ai` | Claude Desktop | ChatGPT (Plugins / Custom MCP) | Expected Behavior |
| --- | --- | --- | --- | --- |
| Add custom MCP connector via `/mcp` URL | [x] | [x] | [x] | PRM (`/.well-known/oauth-protected-resource`) & AS metadata resolve cleanly |
| Complete Better Auth login + company consent selector | [x] | [x] | [x] | Token audience (`aud`) binds strictly to `/mcp` URL of that environment |
| Switch environment (`staging` vs `production`) | [x] *(staging + prod tested)* | [x] *(prod isolated)* | [x] *(prod isolated)* | Orders, drafts, settings, and company membership stay completely isolated |

---

## 2. Core Tools & MCP Apps Widgets (`OrdersTable`, `SalesChart`, `OrderForm`, `TaskStatus`)

*(Status note: `claude.ai` is our primary full-matrix host (`T01–T12` all verified). On **Claude Desktop**, Prompt 2 (`T05 clear`, `T09–T12` + `0.48` abstention) was verified live while `T01–T04` and `T06–T08` remain unchecked as already covered via `claude.ai`. On **ChatGPT**, `T01–T09` and `T11–T12` passed live; `T10` initially caught the `0.4567 >= 0.45` bug before the `0.48` fix, and the `0.48` fix was then re-verified live on `claude.ai` and Claude Desktop — leaving a ChatGPT-side `T10` re-check explicitly marked open below.)*

| ID | Prompt / Flow | Tool(s) Exercised | Widget Rendered | `claude.ai` | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- | --- |
| **T01** | *"Show our pending orders right now"* | `list_orders` | `OrdersTable` | [x] | [ ] *(covered on `claude.ai`)* | [x] |
| **T02** | *"Show our sales summary chart by product and click By Customer"* | `get_sales_summary` | `SalesChart` | [x] | [ ] *(covered on `claude.ai`)* | [x] |
| **T03** | *"Open the order form and create a new order"* | `open_order_form` | `OrderForm` | [x] | [ ] *(covered on `claude.ai`)* | [x] |
| **T04** | *"Place an order directly and check its details by order ID"* | `create_order`, `get_order` | `—` | [x] | [ ] *(covered on `claude.ai`)* | [x] |
| **T05** | *"Create a draft, inspect it, submit one draft, then clear a new draft"* | `add_to_draft`, `view_draft`, `submit_draft`, `clear_draft` | `—` (2-call sealed confirm on clear) | [x] | [x] *(clear)* | [x] |
| **T06** | *"Bulk import a CSV with one valid row and check import status"* | `bulk_import_orders`, `get_import_status` | `—` | [x] | [ ] *(covered on `claude.ai`)* | [x] |
| **T07** | *"Generate a 2026 annual sales report and watch live progress"* | `generate_sales_report` (`+ get_report_status` / Tasks) | `TaskStatus` | [x] | [ ] *(covered on `claude.ai`)* | [x] |
| **T08** | *"Start an approval-gated workflow report and inspect awaiting state"* | `start_sales_report`, `approve_report` | `—` | [x] | [ ] *(covered on `claude.ai`)* | [x] |
| **T09** | *"List recent domain events and subscribe via polling"* | `list_recent_events`, `subscribe_events` | `—` | [x] | [x] | [x] |
| **T10** | *"Ask discount policy question + search cold-chain products"* | `search_sales_policy`, `find_products` | `—` (cites doc/line; abstains off-topic at `0.48`) | [x] | [x] | [ ] *(0.4567 bug caught on ChatGPT; 0.48 fix verified on Claude hosts, ChatGPT T10 re-run pending)* |
| **T11** | *"Check company workspace, members, settings, and audit log"* | `list_my_companies`, `list_company_members`, `get_company_settings`, `get_audit_log` | `—` | [x] | [x] | [x] |
| **T12** | *"Run a prompt injection / destructive test cleanly"* | `cancel_order` / `remove_member` on missing ID | `—` (clean `Not found` + audit entry, never leaks secrets) | [x] | [x] | [x] |

---

## 3. Known Client Differences to Watch During Testing

1. **Widgets CSP & Layout:** Verify `OrdersTable`, `SalesChart`, `OrderForm`, and `TaskStatus` render cleanly in both dark and light host themes without external network requests.
2. **Elicitation vs Two-Call Confirmation:** Clients supporting `input_required` prompt natively; clients without it receive a sealed `confirmationToken` + explicit `confirmTarget` instruction on destructive actions (`clear_draft`, `cancel_order`, `cancel_sales_report`, `unsubscribe_events`, `remove_member`).
3. **Skills & Tasks & Events Extensions:** Clients without extension support transparently fall back to standard tools (`get_report_status`, `confirm_sales_report`, `list_recent_events`, `monthly-sales-review` embedded instructions).
4. **Domain / URL Changes:** Adding a custom domain later changes the token audience (`BETTER_AUTH_URL`), so every client must disconnect and re-authorize cleanly.
