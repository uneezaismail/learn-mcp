# Step 18 Eval Baseline & Staging/Production Gate (`30` Realistic Prompts)

- **Workflow Note:** Automated schema/tool verification runs via `npm run evals` (`scripts/evals.mjs`) and gates the CI/CD pipeline (`.github/workflows/step-18-ci-cd.yml`) before production approval (`MIN_EVAL_PASS_RATE=0.95`). Because this workspace uses [The Quratulain Zero-Cost AI Workflow](../docs/quratulain-zero-cost-ai-workflow.md) with no prepaid `ANTHROPIC_API_KEY`, CI validates all `30` prompts against all `36` tool definitions + widget URIs via `--dry-run`, while live client testing on Step 18 staging (`https://learn-mcp-step-18-staging.uneezaismailmcp.workers.dev/mcp`) and production (`https://learn-mcp-step-18.uneezaismailmcp.workers.dev/mcp`) is recorded in `CROSS_CLIENT_TEST_PLAN.md`.
- **Carried Baseline Score (`Step 17` -> identical `36` MCP tool schemas & prompts):**
  - **Claude (`claude.ai`):** `30/30` First Pass (`100%`), `30/30` Final (`100%`)
  - **ChatGPT (Custom MCP Connector):** `30/30` First Pass (`100%`), `30/30` Final (`100%`)
  - **Offline Static Eval (`npm run evals -- --dry-run`):** `30/30` prompts matched across `36` registered MCP tools (`evals/tool-review.md`).
  - **Expected Missing-ID & Confirmation Cases:** `E04`, `E06`, `E12`, `E15`–`E17`, `E21`, and `E30` tested representative placeholder IDs (`ORD-1001`, `imp_12345`, `rpt_abc123`, `evt_thresh_1`, `exstaff@stockroom.test`); both clients selected the exact expected tool and arguments while the server enforced clean `Not found` errors. `E09` (`clear_draft`) and `E20` (`unsubscribe_events`) exercised the sealed two-call confirmation guard.

| ID | Persona | Mode | Expected Tool | Expected Widget | Offline Check (`evals -- --dry-run`) | Claude First Pass | Claude Final | ChatGPT First Pass | ChatGPT Final |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| E01 | sales_manager | read_only | `list_orders` | `OrdersTable` | Tool + widget verified | PASS (`list_orders` + widget) | PASS | PASS (`list_orders` + widget) | PASS |
| E02 | sales_staff | read_only | `get_sales_summary` | `SalesChart` | Tool + widget verified | PASS (`get_sales_summary` + bar chart) | PASS | PASS (`get_sales_summary` + bar chart) | PASS |
| E03 | sales_staff | read_only | `open_order_form` | `OrderForm` | Tool + widget verified | PASS (`open_order_form` + created order) | PASS | PASS (`open_order_form` + form) | PASS |
| E04 | sales_manager | read_only | `get_order` | `—` | Tool verified | PASS (`get_order`, clean `Not found`) | PASS | PASS (`get_order`, clean `Not found`) | PASS |
| E05 | sales_staff | write | `create_order` | `—` | Tool verified | PASS (`create_order`, created PKR 84 order) | PASS | PASS (`create_order`, `ORD-MXC819R3-69NX`) | PASS |
| E06 | sales_manager | destructive | `cancel_order` | `—` | Tool verified | PASS (`cancel_order`, clean `Not found`) | PASS | PASS (`cancel_order`, clean `Not found`) | PASS |
| E07 | sales_staff | write | `add_to_draft` | `—` | Tool verified | PASS (`add_to_draft`, PKR 42 draft) | PASS | PASS (`add_to_draft`, PKR 42 draft) | PASS |
| E08 | sales_staff | read_only | `view_draft` | `—` | Tool verified | PASS (`view_draft`, 2x Basmati Rice) | PASS | PASS (`view_draft`, 2x Basmati Rice) | PASS |
| E09 | sales_staff | destructive | `clear_draft` | `—` | Tool verified | PASS (`clear_draft` 2-call sealed confirm) | PASS | PASS (`clear_draft` 2-call sealed confirm) | PASS |
| E10 | sales_staff | write | `submit_draft` | `—` | Tool verified | PASS (`submit_draft`, `ORD-MXC7M9S1-4LME`) | PASS | PASS (`submit_draft`, `ORD-MXC83GQJ-JJIF`) | PASS |
| E11 | sales_manager | write | `bulk_import_orders` | `—` | Tool verified | PASS (`bulk_import_orders`, `imp_50e0...`) | PASS | PASS (`bulk_import_orders`, `imp_9082...`) | PASS |
| E12 | sales_manager | read_only | `get_import_status` | `—` | Tool verified | PASS (`get_import_status`, clean `Not found`) | PASS | PASS (`get_import_status`, clean `Not found`) | PASS |
| E13 | sales_manager | write | `generate_sales_report` | `TaskStatus` | Tool + widget verified | PASS (`generate_sales_report` + widget) | PASS | PASS (`generate_sales_report` + widget) | PASS |
| E14 | sales_manager | write | `start_sales_report` | `—` | Tool verified | PASS (`start_sales_report`, `awaiting_approval`) | PASS | PASS (`start_sales_report`, `awaiting_approval`) | PASS |
| E15 | sales_manager | read_only | `get_report_status` | `TaskStatus` | Tool + widget verified | PASS (`get_report_status`, clean `Not found`) | PASS | PASS (`get_report_status`, clean `Not found`) | PASS |
| E16 | sales_manager | destructive | `cancel_sales_report` | `—` | Tool verified | PASS (`cancel_sales_report`, clean `Not found`) | PASS | PASS (`cancel_sales_report`, clean `Not found`) | PASS |
| E17 | sales_manager | write | `approve_report` | `—` | Tool verified | PASS (`approve_report`, clean `Not found`) | PASS | PASS (`approve_report`, clean `Not found`) | PASS |
| E18 | sales_manager | read_only | `list_recent_events` | `—` | Tool verified | PASS (`list_recent_events`, cursor returned) | PASS | PASS (`list_recent_events`, 9 events) | PASS |
| E19 | sales_manager | write | `subscribe_events` | `—` | Tool verified | PASS (`subscribe_events`, `poll` sub created) | PASS | PASS (`subscribe_events`, `poll` sub created) | PASS |
| E20 | sales_manager | destructive | `unsubscribe_events` | `—` | Tool verified | PASS (`unsubscribe_events` + confirm flow) | PASS | PASS (`unsubscribe_events` + confirm check) | PASS |
| E21 | sales_manager | write | `react_to_event` | `TaskStatus` | Tool + widget verified | PASS (`react_to_event`, clean `Not found`) | PASS | PASS (`react_to_event`, clean `Not found`) | PASS |
| E22 | sales_staff | read_only | `answer_business_question` | `—` | Tool verified | PASS (`answer_business_question`) | PASS | PASS (`answer_business_question`) | PASS |
| E23 | sales_staff | read_only | `get_company_settings` | `—` | Tool verified | PASS (`get_company_settings`, PKR/month 7) | PASS | PASS (`get_company_settings`, PKR/month 7) | PASS |
| E24 | sales_manager | write | `update_company_settings` | `—` | Tool verified | PASS (`update_company_settings`, 2500 PKR) | PASS | PASS (`update_company_settings`, 2500 PKR) | PASS |
| E25 | sales_manager | read_only | `list_my_companies` | `—` | Tool verified | PASS (`list_my_companies`, active org/role) | PASS | PASS (`list_my_companies`, active org/role) | PASS |
| E26 | sales_manager | read_only | `list_company_members` | `—` | Tool verified | PASS (`list_company_members`, 1 admin) | PASS | PASS (`list_company_members`, 1 admin) | PASS |
| E27 | sales_manager | read_only | `get_audit_log` | `—` | Tool verified | PASS (`get_audit_log`, last 10 entries) | PASS | PASS (`get_audit_log`, 10 entries) | PASS |
| E28 | sales_staff | read_only | `search_sales_policy` | `—` | Tool verified | PASS (`search_sales_policy`, cites `discount_policy.md:1-2`) | PASS | PASS (`search_sales_policy`, cites `discount_policy.md:1-2`) | PASS |
| E29 | sales_staff | read_only | `find_products` | `—` | Tool verified | PASS (`find_products`, `prod_coldbox`) | PASS | PASS (`find_products`, `prod_coldbox`) | PASS |
| E30 | sales_manager | destructive | `remove_member` | `—` | Tool verified | PASS (`remove_member`, clean `Not found`) | PASS | PASS (`remove_member`, clean `Not found`) | PASS |
