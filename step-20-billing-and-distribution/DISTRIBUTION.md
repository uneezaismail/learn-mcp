# Step 20 Distribution & Directory Submission Readiness (`learn-mcp-step-20`)

Prepared for **Claude Connectors Directory** and **ChatGPT Plugin Directory** review against Anthropic's connector submission criteria, `.claude/skills/build-mcp-app/references/directory-checklist.md`, and OpenAI's Plugin Guidelines (Section 5.1 Commerce & Monetization).

---

## 1. Custom Connector vs. Public Directory Listing

- **Private / Single-Client Enterprise Rollout:** Distribute the server as a **Custom Connector** (`https://learn-mcp-step-20.uneezaismailmcp.workers.dev/mcp`) behind Better Auth + Organization / `@better-auth/sso` (OIDC/SAML). No public directory review is needed and custom invoicing or enterprise dedicated Neon DBs can be managed directly.
- **Public Multi-Tenant SaaS Distribution:** Submit to Claude Connectors Directory and ChatGPT Plugin Directory using OAuth 2.1 + CIMD + DCR, public `/privacy` and `/terms`, reviewer test credentials, and mode-appropriate billing behavior (`DIRECTORY_LISTING_MODE`).

---

## 2. Claude Connectors Directory Checklist (`.claude/skills/build-mcp-app/references/directory-checklist.md`)

| Area | Requirement | Implementation in `learn-mcp-step-20` | Status |
| --- | --- | --- | --- |
| **Auth** | OAuth 2.1 (DCR or CIMD) — never static bearer tokens | Better Auth OAuth 2.1 + CIMD (`@better-auth/cimd`) + DCR (`@better-auth/mcp`) + `/.well-known/oauth-protected-resource` + `/.well-known/oauth-authorization-server` | Ready |
| **Tool annotations** | Every tool sets `annotations.title` + `readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint` | Enforced centrally on all 41 registered tools via `server.registerTool` wrapper (explicit `annotations.title` + boolean `readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`; `openWorldHint: true` on `upgrade_plan`, `subscribe_events`, `search_sales_policy`, `find_products`, `index_policy_document`) | Ready |
| **Tool names** | `<= 64` chars, `snake_case` / `kebab-case` | All tool names strictly `<= 32` chars lowercase `snake_case` | Ready |
| **Widget layout** | Inline height `<= 500px`, no nested scroll containers, touch targets, WCAG-AA contrast | All 6 widgets share `widgets/shared/widget.css` + `WidgetShell` (`KpiCard`, `OrdersTable`, `SalesChart`, `OrderForm`, `TaskStatus`, `PlanStatus`) | Ready |
| **Theming** | `background: transparent`, `color-scheme: light dark`, adopt `applyHostStyleVariables` | Included in `widgets/shared/widget.css` + `<meta name="color-scheme" content="light dark">` | Ready |
| **External links** | Use `app.openLink`; declare allowed origins in connector config | `PlanStatus.tsx` uses `app.openLink({ url })`; **Allowed Link URIs** must declare `https://checkout.stripe.com` & `https://learn-mcp-step-20.uneezaismailmcp.workers.dev` | Ready |
| **Checkout safety** | Never collect card details inside chat or widgets | Payment executes strictly outside chat via Stripe Checkout URL (`inputRequired.elicitUrl` or `app.openLink`) | Ready |
| **Privacy & Terms** | Public HTTPS endpoints accessible without sign-in | Live at `GET /privacy` and `GET /terms` on Worker origin | Ready |
| **Directory screenshots** | 3–5 PNGs, `>= 1000px` wide, cropped strictly to app response (no prompt bar/PII) | Captured live in `claude*.png` and `chatgpt*.png`; before final directory upload, export 3–5 wide (`>= 1000px`) response-only crops | Pending for directory upload |

---

## 3. ChatGPT Plugin Directory Compliance (`DIRECTORY_LISTING_MODE`)

Per **OpenAI Plugin Guidelines §5.1 (Commerce and Monetization)**:
> A listed ChatGPT plugin may not sell subscriptions, promote upgrades, or link to external checkout inside chat responses or widgets.

**How `learn-mcp-step-20` handles this cleanly:**
- Setting `DIRECTORY_LISTING_MODE = "chatgpt"` in `wrangler.jsonc` (`vars` or a dedicated Worker environment) keeps **every server-side plan and Durable Object monthly usage limit strictly enforced (`40` calls / `5` reports / `5` imports on Free, etc.)** while:
  1. `get_my_plan` and `PlanStatus` set `allowUpgradeLinks: false` and `upgradeUrl: null` (hiding the Upgrade button cleanly).
  2. Plan-limit error messages drop `checkout.stripe.com` / upgrade links (`"Contact your workspace administrator for quota options."`).
  3. `upgrade_plan` and `GET /billing/upgrade` are disabled in `chatgpt` listing mode so no checkout promotion occurs inside ChatGPT.
- Default `DIRECTORY_LISTING_MODE = "standard"` (used for custom connector testing & Claude) keeps external Stripe Checkout test-mode upgrades active.

---

## 4. Draft Privacy Policy & Terms Summary

Both endpoints are live and served directly by the Worker (`src/index.ts`):
- **Privacy Policy (`https://learn-mcp-step-20.uneezaismailmcp.workers.dev/privacy`):** Explains OAuth 2.1 token scoping (`org_id` + `user_id`), PostgreSQL Forced Row-Level Security isolation across shared & dedicated tenants, zero storage of payment card details (Stripe Checkout handles PCI scope off-site), and non-PII structured audit logs (`public.audit_logs`).
- **Terms of Service (`https://learn-mcp-step-20.uneezaismailmcp.workers.dev/terms`):** Covers subscription tiers (`Starter Free $0/mo`, `Growth Pro $29/mo`, `Scale Team $99/mo`), monthly quota enforcement & reset cadence (UTC 1st of month), test-mode billing scope, and automatic suspension of queued jobs upon cancellation.

---

## 5. Reviewer Test Account Plan (No Secrets Committed)

When submitting to a directory reviewer portal (never commit reviewer passwords to Git):
1. Provision one dedicated test organization (`Stockroom Reviewer Sandbox`) in D1 + Neon on the `Pro` plan (or `Free` + reviewer Stripe test promo).
2. Provide email + password **only in the private directory submission form's reviewer-credentials box**, never in git.
3. Include 3 deterministic test prompts:
   - `"Show my company plan and monthly usage"` → triggers `get_my_plan` + `PlanStatus`
   - `"How did we do last quarter and what is our sales forecast?"` → triggers `get_sales_kpis` + `SalesChart`
   - `"List our pending orders"` → triggers `list_orders` + `OrdersTable`

---

## 6. Still Missing Before an Actual Public Submission

1. **Stripe Test -> Production Switch (Outside Bootcamp):** This bootcamp intentionally enforces **Stripe Test Mode only** (`sk_test_` required; `sk_live_` rejected in `src/security.ts`). Live listing would require a real business Stripe account + legal review.
2. **Custom Verified Domain:** Production directory listings recommend a verified custom domain (e.g., `mcp.stockroom.example`) rather than `*.workers.dev` (avoided here under the Zero-Cost Workflow).
3. **Directory Portal Upload & 1000px+ Response-Only Crops:** Creating separate `>= 1000px` widget-only crop exports if submitting publicly to Anthropic/OpenAI portals. *(Bootcamp Step 20 requires preparing `DISTRIBUTION.md`, not submitting live to directories.)*
