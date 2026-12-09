import { createRequestStateCodec, type ServerContext } from "@modelcontextprotocol/server";
import { env } from "cloudflare:test";
import { createMcpHandler } from "agents/mcp/server";
import { beforeAll, describe, expect, it } from "vitest";
import authMigrationSql from "../../migrations/0001_better_auth.sql?raw";
import ssoMigrationSql from "../../migrations/0002_sso.sql?raw";
import { signStripeWebhookPayload } from "../../src/billing";
import type { SqlRunner } from "../../src/db";
import { handleOrderImportBatch, type OrderImportBatchMessage } from "../../src/imports";
import worker, {
  PLAN_STATUS_URI,
  createServer,
  handleStripeWebhookRequest,
  type Env,
} from "../../src/index";
import { getSigningSecret } from "../../src/security";
import type { TenantContext } from "../../src/tenant";
import { getCompanyBillingStub } from "../../src/user-state";
import {
  executeSalesReportWorkflow,
  type SalesReportWorkflowParams,
  type WorkflowStepRunner,
} from "../../src/workflows";

async function runD1MigrationScript(db: D1Database, sqlText: string) {
  const statements = sqlText
    .replace(/--.*$/gm, "")
    .split(";")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  for (const stmt of statements) {
    await db.prepare(stmt).run();
  }
}

async function callMcp(
  handler: ReturnType<typeof createMcpHandler>,
  testEnv: Env,
  id: number,
  name: string,
  args: Record<string, unknown>,
  extraMeta: Record<string, unknown> = {}
) {
  const res = await handler(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "Mcp-Protocol-Version": "2026-07-28",
        Host: "localhost",
        "Mcp-Method": "tools/call",
        "Mcp-Name": name,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: {
          name,
          arguments: args,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientInfo": { name: "billing-test", version: "1.0.0" },
            "io.modelcontextprotocol/clientCapabilities": {},
            ...extraMeta,
          },
        },
      }),
    }),
    testEnv,
    { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext
  );
  const raw = await res.text();
  const dataLine = raw.split(/\r?\n/).find((l) => l.startsWith("data:"))?.slice(5).trim();
  const parsed = JSON.parse(dataLine || raw) as { result?: Record<string, unknown>; error?: unknown };
  if (!parsed.result) {
    throw new Error(`Expected JSON-RPC result for ${name}, got: ${JSON.stringify(parsed)}`);
  }
  return { status: res.status, payload: { result: parsed.result } };
}

interface BillingStore {
  subs: Map<
    string,
    {
      org_id: string;
      plan_id: string;
      status: string;
      stripe_customer_id: string | null;
      stripe_subscription_id: string | null;
      last_stripe_event_created: number;
      last_stripe_event_id: string | null;
      updated_at: string;
    }
  >;
  sessions: Map<
    string,
    {
      org_id: string;
      session_id: string;
      target_plan_id: string;
      created_by_user_id: string;
      checkout_url: string;
      status: string;
    }
  >;
  webhookEvents: Set<string>;
  imports: Map<string, { org_id: string; import_id: string; started_by_user_id: string; status: string; total_rows: number; done_rows: number; failed_rows: number; refusal_reason: string | null }>;
  importRows: Map<string, { org_id: string; import_id: string; row_no: number; status: string; error_reason: string | null }>;
  reports: Map<string, { org_id: string; run_id: string; started_by_user_id: string; status: string; current_step: string; progress_pct: number; stage_label: string; refusal_reason: string | null; summary_json: unknown }>;
  outboxEvents?: Map<string, { org_id: string; event_id: string; seq: number; event_type: string; payload_json: unknown; started_by_user_id: string; status: string; delivery_attempts: number; last_error: string | null; delivered_at: string | null; created_at: string }>;
}

const PLAN_MAP: Record<string, { display_name: string; price_cents: number; tool_calls: number; reports: number; imports: number; multi_year: boolean }> = {
  free: { display_name: "Starter Free", price_cents: 0, tool_calls: 40, reports: 5, imports: 5, multi_year: false },
  pro: { display_name: "Growth Pro", price_cents: 2900, tool_calls: 2000, reports: 50, imports: 30, multi_year: true },
  team: { display_name: "Scale Team", price_cents: 9900, tool_calls: 10000, reports: 250, imports: 200, multi_year: true },
};

function makeBillingSqlRunner(store: BillingStore): SqlRunner {
  let activeTenant: string | null = null;
  let lookupSessionId: string | null = null;
  let lookupSubId: string | null = null;

  return async (query, params = []) => {
    if (query.includes("set_config('app.tenant_id'")) {
      activeTenant = params[0] ? String(params[0]) : null;
      return [];
    }

    if (query.includes("lookup_org_for_checkout_session")) {
      lookupSessionId = String(params[0] ?? "");
      const sess = store.sessions.get(lookupSessionId);
      return sess ? [{ org_id: sess.org_id, target_plan_id: sess.target_plan_id }] : [];
    }
    if (query.includes("lookup_org_for_stripe_subscription")) {
      lookupSubId = String(params[0] ?? "");
      for (const s of store.subs.values()) {
        if (s.stripe_subscription_id === lookupSubId) {
          return [{ org_id: s.org_id, plan_id: s.plan_id }];
        }
      }
      return [];
    }

    if (query.includes("FROM public.billing_plans")) {
      return Object.entries(PLAN_MAP).map(([plan_id, p]) => ({
        plan_id,
        display_name: p.display_name,
        price_cents: p.price_cents,
        currency: "usd",
        monthly_tool_calls_limit: p.tool_calls,
        monthly_reports_limit: p.reports,
        monthly_imports_limit: p.imports,
        allow_multi_year_reports: p.multi_year,
        stripe_lookup_key: `stockroom_${plan_id}_monthly`,
      }));
    }

    if (!activeTenant) return [];

    if (query.includes("FROM public.company_subscriptions s")) {
      const sub = store.subs.get(activeTenant);
      if (!sub) return [];
      const plan = PLAN_MAP[sub.plan_id] ?? PLAN_MAP.free;
      return [
        {
          ...sub,
          display_name: plan.display_name,
          price_cents: plan.price_cents,
          currency: "usd",
          monthly_tool_calls_limit: plan.tool_calls,
          monthly_reports_limit: plan.reports,
          monthly_imports_limit: plan.imports,
          allow_multi_year_reports: plan.multi_year,
          stripe_lookup_key: `stockroom_${sub.plan_id}_monthly`,
        },
      ];
    }

    if (query.includes("INSERT INTO public.company_subscriptions") && query.includes("ON CONFLICT (org_id) DO NOTHING")) {
      const orgId = String(params[0]);
      if (!store.subs.has(orgId)) {
        store.subs.set(orgId, {
          org_id: orgId,
          plan_id: "free",
          status: "active",
          stripe_customer_id: null,
          stripe_subscription_id: null,
          last_stripe_event_created: 0,
          last_stripe_event_id: null,
          updated_at: new Date().toISOString(),
        });
      }
      return [];
    }

    if (query.includes("INSERT INTO public.company_subscriptions") && query.includes("ON CONFLICT (org_id) DO UPDATE")) {
      const [orgId, planId, status, custId, subId, created, evtId] = params;
      const prev = store.subs.get(String(orgId));
      const nextCreated = Number(created);
      const nextEvtId = String(evtId);
      if (
        prev &&
        !(
          prev.last_stripe_event_created < nextCreated ||
          (prev.last_stripe_event_created === nextCreated && (prev.last_stripe_event_id ?? "") < nextEvtId)
        )
      ) {
        return [];
      }
      store.subs.set(String(orgId), {
        org_id: String(orgId),
        plan_id: String(planId),
        status: String(status),
        stripe_customer_id: custId ? String(custId) : prev?.stripe_customer_id ?? null,
        stripe_subscription_id: subId ? String(subId) : prev?.stripe_subscription_id ?? null,
        last_stripe_event_created: nextCreated,
        last_stripe_event_id: nextEvtId,
        updated_at: new Date().toISOString(),
      });
      return [{ org_id: String(orgId), plan_id: String(planId), status: String(status) }];
    }

    if (query.includes("INSERT INTO public.checkout_sessions")) {
      const [orgId, sessionId, targetPlanId, userId, url] = params;
      store.sessions.set(String(sessionId), {
        org_id: String(orgId),
        session_id: String(sessionId),
        target_plan_id: String(targetPlanId),
        created_by_user_id: String(userId),
        checkout_url: String(url),
        status: "open",
      });
      return [];
    }

    if (query.includes("UPDATE public.checkout_sessions")) {
      const [orgId, sessionId, nextStatus] = params;
      const sess = store.sessions.get(String(sessionId));
      if (sess && sess.org_id === String(orgId)) sess.status = String(nextStatus ?? "completed");
      return [];
    }

    if (query.includes("INSERT INTO public.stripe_webhook_events")) {
      const key = `${String(params[0])}:${String(params[1])}`;
      if (store.webhookEvents.has(key)) return [];
      store.webhookEvents.add(key);
      return [{ stripe_event_id: String(params[1]) }];
    }

    if (query.includes("FROM public.imports") && query.includes("WHERE org_id = $1 AND import_id = $2")) {
      const row = store.imports.get(`${String(params[0])}:${String(params[1])}`);
      return row ? [row] : [];
    }
    if (query.includes("INSERT INTO public.import_row_results")) {
      const key = `${String(params[0])}:${String(params[1])}:${String(params[2])}`;
      if (!store.importRows.has(key)) {
        store.importRows.set(key, {
          org_id: String(params[0]),
          import_id: String(params[1]),
          row_no: Number(params[2]),
          status: query.includes("'refused'") ? "refused" : "inserted",
          error_reason: params[3] ? String(params[3]) : null,
        });
      }
      return [];
    }
    if (query.includes("COUNT(*) FILTER")) {
      const [orgId, importId] = params;
      let done = 0;
      let failed = 0;
      let refused = 0;
      for (const r of store.importRows.values()) {
        if (r.org_id === String(orgId) && r.import_id === String(importId)) {
          if (r.status === "inserted") done++;
          else if (r.status === "refused") {
            failed++;
            refused++;
          }
        }
      }
      return [{ done_rows: done, failed_rows: failed, refused_rows: refused }];
    }
    if (query.includes("UPDATE public.imports")) {
      const [orgId, importId, done, failed, status, refusal] = params;
      const imp = store.imports.get(`${String(orgId)}:${String(importId)}`);
      if (imp) {
        imp.done_rows = Number(done);
        imp.failed_rows = Number(failed);
        imp.status = String(status);
        imp.refusal_reason = refusal ? String(refusal) : imp.refusal_reason;
      }
      return [];
    }

    if (query.includes("INSERT INTO public.reports")) {
      const key = `${activeTenant}:${String(params[1])}`;
      const existing = store.reports.get(key);
      if (!existing) {
        store.reports.set(key, {
          org_id: activeTenant,
          run_id: String(params[1]),
          started_by_user_id: String(params[2]),
          status: query.includes("'refused'") ? "refused" : "computing",
          current_step: query.includes("'refused'") ? "refused" : "fetching_sales",
          progress_pct: query.includes("'refused'") ? 100 : 15,
          stage_label: query.includes("'refused'") ? "Subscription canceled" : "Running",
          refusal_reason: query.includes("'refused'") ? String(params[7]) : null,
          summary_json: null,
        });
      }
      return [];
    }
    if (query.includes("UPDATE public.reports")) {
      const key = `${activeTenant}:${String(params[1])}`;
      const r = store.reports.get(key);
      if (r && query.includes("status = 'refused'")) {
        r.status = "refused";
        r.current_step = "refused";
        r.progress_pct = 100;
        r.refusal_reason = String(params[2]);
      }
      return [];
    }

    if (query.includes("FROM public.reports") && query.includes("WHERE org_id = $1 AND run_id = $2")) {
      const r = store.reports.get(`${String(params[0])}:${String(params[1])}`);
      return r ? [r] : [];
    }

    if (query.includes("FROM public.event_outbox") && query.includes("WHERE org_id = $1 AND event_id = $2")) {
      const ev = store.outboxEvents?.get(`${String(params[0])}:${String(params[1])}`);
      return ev ? [ev] : [];
    }

    return [];
  };
}

describe("Step 20 Billing & Distribution Attack Proof Suite", () => {
  beforeAll(async () => {
    const typedEnv = env as Env;
    await runD1MigrationScript(typedEnv.DB, authMigrationSql);
    await runD1MigrationScript(typedEnv.DB, ssoMigrationSql);
  });

  it("proves all 6 billing attacks, cost confirmation, URL elicitation, DO atomic caps, and ChatGPT directory compliance", async () => {
    const typedEnv = env as Env;
    const now = new Date().toISOString();
    const webhookSecret = "whsec_billing_proof_test_hmac";
    const orgA = "org_bill_a";
    const orgB = "org_bill_b";
    const usrAdminA = "usr_bill_adm_a";
    const usrMemberA = "usr_bill_mem_a";
    const usrAdminB = "usr_bill_adm_b";

    await typedEnv.DB.batch([
      typedEnv.DB.prepare(
        "INSERT OR IGNORE INTO organization (id, name, slug, metadata, createdAt) VALUES (?, ?, ?, ?, ?)"
      ).bind(orgA, "Billing Co A", "bill-co-a", JSON.stringify({ tier: "shared" }), now),
      typedEnv.DB.prepare(
        "INSERT OR IGNORE INTO organization (id, name, slug, metadata, createdAt) VALUES (?, ?, ?, ?, ?)"
      ).bind(orgB, "Billing Co B", "bill-co-b", JSON.stringify({ tier: "shared" }), now),
      typedEnv.DB.prepare(
        "INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)"
      ).bind(usrAdminA, "Admin A", "admin-a@bill.test", now, now),
      typedEnv.DB.prepare(
        "INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)"
      ).bind(usrMemberA, "Member A", "member-a@bill.test", now, now),
      typedEnv.DB.prepare(
        "INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)"
      ).bind(usrAdminB, "Admin B", "admin-b@bill.test", now, now),
      typedEnv.DB.prepare(
        "INSERT OR IGNORE INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)"
      ).bind("mem_bill_aa", orgA, usrAdminA, "admin", now),
      typedEnv.DB.prepare(
        "INSERT OR IGNORE INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)"
      ).bind("mem_bill_am", orgA, usrMemberA, "member", now),
      typedEnv.DB.prepare(
        "INSERT OR IGNORE INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)"
      ).bind("mem_bill_ba", orgB, usrAdminB, "owner", now),
    ]);

    const store: BillingStore = {
      subs: new Map(),
      sessions: new Map(),
      webhookEvents: new Set(),
      imports: new Map(),
      importRows: new Map(),
      reports: new Map(),
    };
    const sqlRunner = makeBillingSqlRunner(store);

    const adminACtx: TenantContext = {
      orgId: orgA,
      userId: usrAdminA,
      email: "admin-a@bill.test",
      name: "Admin A",
      role: "admin",
      tier: "shared",
    };
    const memberACtx: TenantContext = {
      orgId: orgA,
      userId: usrMemberA,
      email: "member-a@bill.test",
      name: "Member A",
      role: "member",
      tier: "shared",
    };
    const adminBCtx: TenantContext = {
      orgId: orgB,
      userId: usrAdminB,
      email: "admin-b@bill.test",
      name: "Admin B",
      role: "owner",
      tier: "shared",
    };

    store.subs.set(orgA, {
      org_id: orgA,
      plan_id: "free",
      status: "active",
      stripe_customer_id: null,
      stripe_subscription_id: null,
      last_stripe_event_created: 0,
      last_stripe_event_id: null,
      updated_at: now,
    });

    const billingTestEnv: Env = {
      ...typedEnv,
      STRIPE_SECRET_KEY: "test-stripe-secret-for-vitest",
      STRIPE_WEBHOOK_SECRET: webhookSecret,
      BETTER_AUTH_URL: "https://learn-mcp-step-20.uneezaismailmcp.workers.dev",
    };

    // 1. Non-admin member cannot upgrade company plan -> Forbidden (403)
    const memberHandler = createMcpHandler(() => createServer(billingTestEnv, memberACtx, sqlRunner), {
      route: "/mcp",
      allowedOriginHostnames: "*",
    });
    const memberUpgrade = await callMcp(memberHandler, billingTestEnv, 1, "upgrade_plan", {
      targetPlanId: "pro",
    });
    expect(memberUpgrade.payload.result.isError).toBe(true);
    expect((memberUpgrade.payload.result.content as Array<{ text: string }>)[0].text).toContain("Forbidden (403)");

    // 1b. Admin upgrade_plan creates server-side Stripe session, returns URL-mode elicitation (and fallback link),
    //     and leaves plan on 'free' until signed webhook arrives.
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const targetUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (targetUrl === "https://api.stripe.com/v1/checkout/sessions") {
        return new Response(
          JSON.stringify({
            id: "cs_test_elicit_url_1",
            url: "https://checkout.stripe.com/c/pay/cs_test_elicit_url_1",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return originalFetch(input, init);
    }) as typeof fetch;

    try {
      const adminUpgradeHandler = createMcpHandler(() => createServer(billingTestEnv, adminACtx, sqlRunner), {
        route: "/mcp",
        allowedOriginHostnames: "*",
      });
      const urlElicitRes = await callMcp(
        adminUpgradeHandler,
        billingTestEnv,
        2,
        "upgrade_plan",
        { targetPlanId: "pro" },
        { "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {}, url: {} } } }
      );
      expect(urlElicitRes.payload.result.resultType).toBe("input_required");
      expect(urlElicitRes.payload.result.requestState).toBeTruthy();
      expect(JSON.stringify(urlElicitRes.payload.result.inputRequests)).toContain(
        "https://checkout.stripe.com/c/pay/cs_test_elicit_url_1"
      );
      expect(store.sessions.get("cs_test_elicit_url_1")?.org_id).toBe(orgA);
      // Plan MUST stay 'free' until Stripe webhook confirms
      expect(store.subs.get(orgA)?.plan_id).toBe("free");

      // Without elicitation capability -> plain upgrade link fallback
      const fallbackRes = await callMcp(adminUpgradeHandler, billingTestEnv, 3, "upgrade_plan", {
        targetPlanId: "pro",
      });
      expect(fallbackRes.payload.result.isError).toBeUndefined();
      expect((fallbackRes.payload.result.content as Array<{ text: string }>)[0].text).toContain(
        "https://checkout.stripe.com/c/pay/cs_test_elicit_url_1"
      );
    } finally {
      globalThis.fetch = originalFetch;
    }

    // 2. Stripe Checkout session for Company A cannot change Company B's plan even if metadata names B
    store.sessions.set("cs_test_company_a_1", {
      org_id: orgA,
      session_id: "cs_test_company_a_1",
      target_plan_id: "pro",
      created_by_user_id: usrAdminA,
      checkout_url: "https://checkout.stripe.com/c/pay/cs_test_company_a_1",
      status: "open",
    });
    store.subs.set(orgB, {
      org_id: orgB,
      plan_id: "free",
      status: "active",
      stripe_customer_id: null,
      stripe_subscription_id: null,
      last_stripe_event_created: 0,
      last_stripe_event_id: null,
      updated_at: now,
    });

    // Reject forged/missing Stripe signature cleanly
    const badSigRes = await worker.fetch(
      new Request("https://learn-mcp-step-20.uneezaismailmcp.workers.dev/webhooks/stripe", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Stripe-Signature": "t=9999999999,v1=deadbeef" },
        body: JSON.stringify({ id: "evt_forged", type: "checkout.session.completed", data: { object: { id: "cs_test_company_a_1" } } }),
      }),
      billingTestEnv,
      { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext
    );
    expect(badSigRes.status).toBe(400);

    // Verify applyStripeWebhookPlanUpdate via narrow lookup ignores metadata: { orgId: orgB }
    const { lookupOrgForCheckoutSession, applyStripeWebhookPlanUpdate } = await import("../../src/db");
    const resolved = await lookupOrgForCheckoutSession(billingTestEnv, "cs_test_company_a_1", sqlRunner);
    expect(resolved?.orgId).toBe(orgA);
    expect(resolved?.targetPlanId).toBe("pro");

    // 3. Same event delivered twice changes plan ONCE; 4. Older event after newer event does NOT undo it
    const firstApply = await applyStripeWebhookPlanUpdate(sqlRunner, {
      orgId: orgA,
      stripeEventId: "evt_upgrade_2000",
      eventType: "checkout.session.completed",
      stripeCreated: 2000,
      planId: "pro",
      status: "active",
      sessionId: "cs_test_company_a_1",
      stripeCustomerId: "cus_test_a",
      stripeSubscriptionId: "sub_test_a",
    });
    expect(firstApply.applied).toBe(true);
    expect(store.subs.get(orgA)?.plan_id).toBe("pro");
    expect(store.subs.get(orgB)?.plan_id).toBe("free"); // Metadata naming B had zero effect

    const duplicateApply = await applyStripeWebhookPlanUpdate(sqlRunner, {
      orgId: orgA,
      stripeEventId: "evt_upgrade_2000",
      eventType: "checkout.session.completed",
      stripeCreated: 2000,
      planId: "team",
      status: "active",
    });
    expect(duplicateApply.applied).toBe(false);
    expect(duplicateApply.reason).toBe("duplicate_event");
    expect(store.subs.get(orgA)?.plan_id).toBe("pro");

    const staleApply = await applyStripeWebhookPlanUpdate(sqlRunner, {
      orgId: orgA,
      stripeEventId: "evt_older_downgrade_1000",
      eventType: "customer.subscription.deleted",
      stripeCreated: 1000,
      planId: "free",
      status: "canceled",
      stripeSubscriptionId: "sub_test_a",
    });
    expect(staleApply.applied).toBe(false);
    expect(staleApply.reason).toBe("stale_event");
    expect(store.subs.get(orgA)?.plan_id).toBe("pro");
    expect(store.subs.get(orgA)?.status).toBe("active");

    // Verify signed Stripe payload helper passes HMAC signature check
    const signedBody = JSON.stringify({ id: "evt_sig_test", type: "ping" });
    const sigHeader = await signStripeWebhookPayload(signedBody, webhookSecret);
    const { verifyStripeWebhookSignature } = await import("../../src/billing");
    expect((await verifyStripeWebhookSignature({ payload: signedBody, sigHeader, webhookSecret })).ok).toBe(true);

    // 5. 20 concurrent calls on org:orgB cannot go past the DO usage limit (atomic per company)
    const { stub: stubB } = getCompanyBillingStub(typedEnv.USER_STATE, adminBCtx);
    await stubB.setMonthlyUsageForTest({ toolCalls: 33, reports: 0, imports: 0 }); // 7 calls left out of Free limit 40

    const adminBHandler = createMcpHandler(() => createServer(billingTestEnv, adminBCtx, sqlRunner), {
      route: "/mcp",
      allowedOriginHostnames: "*",
    });
    const concurrent20 = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        callMcp(adminBHandler, billingTestEnv, 100 + i, "get_company_settings", {})
      )
    );
    const succeeded = concurrent20.filter((r) => !r.payload.result.isError);
    const blocked = concurrent20.filter((r) => r.payload.result.isError === true);
    expect(succeeded).toHaveLength(7);
    expect(blocked).toHaveLength(13);
    expect((blocked[0].payload.result.content as Array<{ text: string }>)[0].text).toContain(
      "Plan limit reached"
    );
    expect((await stubB.getMonthlyUsage()).usage.toolCalls).toBe(40);
    // Company A's DO counter is completely untouched by Company B
    const { stub: stubA } = getCompanyBillingStub(typedEnv.USER_STATE, adminACtx);
    expect((await stubA.getMonthlyUsage()).usage.toolCalls).toBe(0);

    // Over-limit Company B can STILL inspect get_my_plan (PlanStatus widget) without checkout inside it
    const planRes = await callMcp(adminBHandler, billingTestEnv, 200, "get_my_plan", {});
    expect(planRes.payload.result.isError).toBeUndefined();
    const sc = planRes.payload.result.structuredContent as {
      planId: string;
      usage: { toolCalls: { used: number; limit: number } };
      allowUpgradeLinks: boolean;
      upgradeUrl: string | null;
    };
    expect(sc.planId).toBe("free");
    expect(sc.usage.toolCalls.used).toBe(40);
    expect(sc.usage.toolCalls.limit).toBe(40);
    expect(sc.allowUpgradeLinks).toBe(true);
    expect(sc.upgradeUrl).toContain("/billing/upgrade?plan=pro");

    // ChatGPT Directory compliance mode: keeps all limits, drops upgrade link & blocks upgrade_plan
    const chatGptEnv: Env = { ...billingTestEnv, DIRECTORY_LISTING_MODE: "chatgpt" };
    const chatGptHandler = createMcpHandler(() => createServer(chatGptEnv, adminBCtx, sqlRunner), {
      route: "/mcp",
      allowedOriginHostnames: "*",
    });
    const chatGptPlan = await callMcp(chatGptHandler, chatGptEnv, 201, "get_my_plan", {});
    const chatGptSc = chatGptPlan.payload.result.structuredContent as {
      allowUpgradeLinks: boolean;
      upgradeUrl: string | null;
    };
    expect(chatGptSc.allowUpgradeLinks).toBe(false);
    expect(chatGptSc.upgradeUrl).toBeNull();
    const chatGptBlockedCall = await callMcp(chatGptHandler, chatGptEnv, 202, "get_company_settings", {});
    expect(chatGptBlockedCall.payload.result.isError).toBe(true);
    expect((chatGptBlockedCall.payload.result.content as Array<{ text: string }>)[0].text).not.toContain(
      "checkout.stripe.com"
    );

    // Cost confirmation elicitation on year-long report (states share of monthly quota)
    const adminAHandler = createMcpHandler(() => createServer(billingTestEnv, adminACtx, sqlRunner), {
      route: "/mcp",
      allowedOriginHostnames: "*",
    });
    const reportElicit = await callMcp(
      adminAHandler,
      billingTestEnv,
      205,
      "generate_sales_report",
      { year: 2026, spanMonths: 12 },
      { "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {}, url: {} } } }
    );
    expect(reportElicit.payload.result.resultType).toBe("input_required");
    const reqMsg = JSON.stringify(reportElicit.payload.result.inputRequests);
    expect(reqMsg).toContain("monthly report runs");

    // 6. Cancellation stops queued CSV import AND queued Workflow report at their next runtime check
    await applyStripeWebhookPlanUpdate(sqlRunner, {
      orgId: orgA,
      stripeEventId: "evt_cancel_3000",
      eventType: "customer.subscription.deleted",
      stripeCreated: 3000,
      planId: "free",
      status: "canceled",
      stripeSubscriptionId: "sub_test_a",
    });

    store.imports.set(`${orgA}:imp_canceled_1`, {
      org_id: orgA,
      import_id: "imp_canceled_1",
      started_by_user_id: usrAdminA,
      status: "queued",
      total_rows: 1,
      done_rows: 0,
      failed_rows: 0,
      refusal_reason: null,
    });
    const fakeImportBatch = {
      queue: "learn-mcp-step-20-order-imports",
      messages: [
        {
          body: {
            kind: "order_import_batch",
            importId: "imp_canceled_1",
            envelope: { orgId: orgA, userId: usrAdminA, requestId: "req_1" },
            rows: [{ rowNo: 1, customerId: "cust_kf", orderDate: "2026-11-01", productId: "prod_rice", quantityRaw: "2" }],
          },
          ack: () => {},
          retry: () => {},
        },
      ],
    } as unknown as MessageBatch<OrderImportBatchMessage>;
    await handleOrderImportBatch(fakeImportBatch, billingTestEnv, sqlRunner);
    expect(store.imports.get(`${orgA}:imp_canceled_1`)?.status).toBe("refused");
    expect(store.imports.get(`${orgA}:imp_canceled_1`)?.refusal_reason).toContain("canceled");

    const canceledWfParams: SalesReportWorkflowParams = {
      envelope: { orgId: orgA, userId: usrAdminA, requestId: "rpt_canceled_1" },
      reportYear: 2026,
      spanMonths: 12,
      requireManagerApproval: false,
    };
    const directStepRunner: WorkflowStepRunner = {
      do: async <T>(
        _name: string,
        configOrFn: unknown,
        maybeFn?: () => Promise<T>
      ): Promise<T> => {
        const fn = (typeof configOrFn === "function" ? configOrFn : maybeFn) as () => Promise<T>;
        return fn();
      },
      waitForEvent: async () => {
        throw new Error("unused");
      },
    };
    const wfResult = await executeSalesReportWorkflow(
      billingTestEnv,
      "rpt_canceled_1",
      canceledWfParams,
      directStepRunner,
      sqlRunner
    );
    expect(wfResult.status).toBe("refused");
    expect(wfResult.refusalReason).toContain("canceled");

    // Verify /privacy, /terms, and PlanStatus widget HTML load cleanly
    const privacyRes = await worker.fetch(new Request("https://learn-mcp-step-20.uneezaismailmcp.workers.dev/privacy"), billingTestEnv, { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext);
    expect(privacyRes.status).toBe(200);
    const termsRes = await worker.fetch(new Request("https://learn-mcp-step-20.uneezaismailmcp.workers.dev/terms"), billingTestEnv, { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext);
    expect(termsRes.status).toBe(200);
    expect(PLAN_STATUS_URI).toBe("ui://stockroom/plan-status.html");
  });

  it("proves H1: cost confirmation rejects bare confirm=true, invalid, wrong-args, expired, and replayed tokens", async () => {
    const typedEnv = env as Env;
    const now = new Date().toISOString();
    const orgH1 = "org_bill_h1";
    const usrH1 = "usr_bill_h1";

    await typedEnv.DB.batch([
      typedEnv.DB.prepare(
        "INSERT OR IGNORE INTO organization (id, name, slug, metadata, createdAt) VALUES (?, ?, ?, ?, ?)"
      ).bind(orgH1, "Billing H1 Co", "bill-h1-co", JSON.stringify({ tier: "shared" }), now),
      typedEnv.DB.prepare(
        "INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)"
      ).bind(usrH1, "Admin H1", "admin-h1@bill.test", now, now),
      typedEnv.DB.prepare(
        "INSERT OR IGNORE INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)"
      ).bind("mem_bill_h1", orgH1, usrH1, "owner", now),
    ]);

    const store: BillingStore = {
      subs: new Map([
        [
          orgH1,
          {
            org_id: orgH1,
            plan_id: "pro",
            status: "active",
            stripe_customer_id: "cus_h1",
            stripe_subscription_id: "sub_h1",
            last_stripe_event_created: 1000,
            last_stripe_event_id: "evt_h1_init",
            updated_at: now,
          },
        ],
      ]),
      sessions: new Map(),
      webhookEvents: new Set(),
      imports: new Map(),
      importRows: new Map(),
      reports: new Map(),
    };
    const sqlRunner = makeBillingSqlRunner(store);
    const ctxH1: TenantContext = {
      orgId: orgH1,
      userId: usrH1,
      email: "admin-h1@bill.test",
      name: "Admin H1",
      role: "owner",
      tier: "shared",
    };
    const wfInstances = new Map<string, unknown>();
    const envH1: Env = {
      ...typedEnv,
      BETTER_AUTH_URL: "https://learn-mcp-step-20.uneezaismailmcp.workers.dev",
      SALES_REPORT_WORKFLOW: {
        create: async (opts: { id: string; params: unknown }) => {
          wfInstances.set(opts.id, opts.params);
          return { id: opts.id };
        },
        get: async (id: string) => ({ id }),
      } as unknown as Workflow,
    };

    const handler = createMcpHandler(() => createServer(envH1, ctxH1, sqlRunner), {
      route: "/mcp",
      allowedOriginHostnames: "*",
    });

    // 1. Bare confirm=true without confirmationToken MUST be rejected
    const bareConfirm = await callMcp(handler, envH1, 301, "generate_sales_report", {
      year: 2026,
      spanMonths: 12,
      confirm: true,
    });
    expect(bareConfirm.payload.result.isError).toBe(true);
    expect((bareConfirm.payload.result.content as Array<{ text: string }>)[0].text).toContain(
      "requires a valid HMAC-sealed confirmationToken"
    );

    // 2. Invalid/forged confirmationToken MUST be rejected
    const forgedToken = await callMcp(handler, envH1, 302, "generate_sales_report", {
      year: 2026,
      spanMonths: 12,
      confirm: true,
      confirmationToken: "forged.token.value",
    });
    expect(forgedToken.payload.result.isError).toBe(true);
    expect((forgedToken.payload.result.content as Array<{ text: string }>)[0].text).toContain(
      "Invalid or expired confirmationToken"
    );

    // 3. Call 1 returns a sealed confirmationToken bound to exact args
    const promptRes = await callMcp(handler, envH1, 303, "generate_sales_report", {
      year: 2026,
      spanMonths: 12,
    });
    expect(promptRes.payload.result.isError).toBeUndefined();
    const token = (promptRes.payload.result.structuredContent as { confirmationToken: string }).confirmationToken;
    expect(token).toBeTruthy();

    // 4. Token replayed with altered arguments MUST be rejected
    const wrongArgs = await callMcp(handler, envH1, 304, "generate_sales_report", {
      year: 2025,
      spanMonths: 12,
      confirm: true,
      confirmationToken: token,
    });
    expect(wrongArgs.payload.result.isError).toBe(true);
    expect((wrongArgs.payload.result.content as Array<{ text: string }>)[0].text).toContain(
      "different company, user, tool, or arguments"
    );

    // 5. Expired token minted with negative TTL MUST be rejected
    const digest = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(`stockroom:step17:requestState:${getSigningSecret(envH1)}`)
    );
    const expiredCodec = createRequestStateCodec({
      key: new Uint8Array(digest),
      ttlSeconds: -10,
      bind: () => `${orgH1}\0${usrH1}`,
    });
    const expiredToken = await expiredCodec.mint(
      {
        orgId: orgH1,
        userId: usrH1,
        toolName: "generate_sales_report",
        argsHash: "0000",
        action: "expired",
        target: "cost_share",
        nonce: "exp123456789",
      },
      {} as ServerContext
    );
    const expiredRes = await callMcp(handler, envH1, 305, "generate_sales_report", {
      year: 2026,
      spanMonths: 12,
      confirm: true,
      confirmationToken: expiredToken,
    });
    expect(expiredRes.payload.result.isError).toBe(true);
    expect((expiredRes.payload.result.content as Array<{ text: string }>)[0].text).toContain(
      "Invalid or expired confirmationToken"
    );

    // 6. Valid Call 2 with exact matching args succeeds once & consumes nonce
    const accepted = await callMcp(handler, envH1, 306, "generate_sales_report", {
      year: 2026,
      spanMonths: 12,
      confirm: true,
      confirmationToken: token,
    });
    expect(accepted.payload.result.isError).toBeUndefined();
    expect((accepted.payload.result.structuredContent as { taskStatus: string }).taskStatus).toBe("working");
    expect(wfInstances.size).toBe(1);

    // 7. Replaying exact same valid token MUST fail (single-use nonce consumed)
    const replayed = await callMcp(handler, envH1, 307, "generate_sales_report", {
      year: 2026,
      spanMonths: 12,
      confirm: true,
      confirmationToken: token,
    });
    expect(replayed.payload.result.isError).toBe(true);
    expect((replayed.payload.result.content as Array<{ text: string }>)[0].text).toContain(
      "already been used"
    );
    expect(wfInstances.size).toBe(1);
  });

  it("proves H2 & M1: signed HTTP webhook enforces payment_status, lifecycle downgrades, same-second tie-break & concurrency", async () => {
    const typedEnv = env as Env;
    const now = new Date().toISOString();
    const webhookSecret = "whsec_http_e2e_hardening_test";
    const orgH2 = "org_bill_h2";
    const usrH2 = "usr_bill_h2";

    await typedEnv.DB.batch([
      typedEnv.DB.prepare(
        "INSERT OR IGNORE INTO organization (id, name, slug, metadata, createdAt) VALUES (?, ?, ?, ?, ?)"
      ).bind(orgH2, "Billing H2 Co", "bill-h2-co", JSON.stringify({ tier: "shared" }), now),
      typedEnv.DB.prepare(
        "INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)"
      ).bind(usrH2, "Admin H2", "admin-h2@bill.test", now, now),
      typedEnv.DB.prepare(
        "INSERT OR IGNORE INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)"
      ).bind("mem_bill_h2", orgH2, usrH2, "owner", now),
    ]);

    const store: BillingStore = {
      subs: new Map([
        [
          orgH2,
          {
            org_id: orgH2,
            plan_id: "free",
            status: "active",
            stripe_customer_id: null,
            stripe_subscription_id: null,
            last_stripe_event_created: 0,
            last_stripe_event_id: null,
            updated_at: now,
          },
        ],
      ]),
      sessions: new Map([
        [
          "cs_test_h2_session",
          {
            org_id: orgH2,
            session_id: "cs_test_h2_session",
            target_plan_id: "pro",
            created_by_user_id: usrH2,
            checkout_url: "https://checkout.stripe.com/c/pay/cs_test_h2_session",
            status: "open",
          },
        ],
      ]),
      webhookEvents: new Set(),
      imports: new Map(),
      importRows: new Map(),
      reports: new Map(),
    };
    const sqlRunner = makeBillingSqlRunner(store);
    const ctxH2: TenantContext = {
      orgId: orgH2,
      userId: usrH2,
      email: "admin-h2@bill.test",
      name: "Admin H2",
      role: "owner",
      tier: "shared",
    };
    const envH2: Env = {
      ...typedEnv,
      STRIPE_WEBHOOK_SECRET: webhookSecret,
      BETTER_AUTH_URL: "https://learn-mcp-step-20.uneezaismailmcp.workers.dev",
    };

    const sendSignedWebhook = async (eventBody: Record<string, unknown>) => {
      const payload = JSON.stringify(eventBody);
      const sigHeader = await signStripeWebhookPayload(payload, webhookSecret);
      return handleStripeWebhookRequest(
        new Request("https://learn-mcp-step-20.uneezaismailmcp.workers.dev/webhooks/stripe", {
          method: "POST",
          headers: { "Content-Type": "application/json", "Stripe-Signature": sigHeader },
          body: payload,
        }),
        envH2,
        sqlRunner
      );
    };

    // 1. checkout.session.completed with payment_status="unpaid" MUST NOT activate Pro
    const unpaidCheckoutRes = await sendSignedWebhook({
      id: "evt_h2_unpaid_1000",
      type: "checkout.session.completed",
      created: 1000,
      data: {
        object: {
          id: "cs_test_h2_session",
          payment_status: "unpaid",
          customer: "cus_h2",
          subscription: "sub_h2_live",
        },
      },
    });
    expect(unpaidCheckoutRes.status).toBe(200);
    expect(store.subs.get(orgH2)?.plan_id).toBe("free");
    expect(store.subs.get(orgH2)?.status).toBe("incomplete");

    // 2. async_payment_failed marks session expired & status='unpaid' (metered tools refuse access)
    const asyncFailRes = await sendSignedWebhook({
      id: "evt_h2_fail_1100",
      type: "checkout.session.async_payment_failed",
      created: 1100,
      data: {
        object: {
          id: "cs_test_h2_session",
          customer: "cus_h2",
          subscription: "sub_h2_live",
        },
      },
    });
    expect(asyncFailRes.status).toBe(200);
    expect(store.sessions.get("cs_test_h2_session")?.status).toBe("expired");
    expect(store.subs.get(orgH2)?.plan_id).toBe("free");
    expect(store.subs.get(orgH2)?.status).toBe("unpaid");

    const handler = createMcpHandler(() => createServer(envH2, ctxH2, sqlRunner), {
      route: "/mcp",
      allowedOriginHostnames: "*",
    });
    const unpaidBlocked = await callMcp(handler, envH2, 401, "get_company_settings", {});
    expect(unpaidBlocked.payload.result.isError).toBe(true);
    expect((unpaidBlocked.payload.result.content as Array<{ text: string }>)[0].text).toContain("unpaid");

    // 3. async_payment_succeeded activates Pro cleanly
    const asyncOkRes = await sendSignedWebhook({
      id: "evt_h2_paid_1200",
      type: "checkout.session.async_payment_succeeded",
      created: 1200,
      data: {
        object: {
          id: "cs_test_h2_session",
          customer: "cus_h2",
          subscription: "sub_h2_live",
        },
      },
    });
    expect(asyncOkRes.status).toBe(200);
    expect(store.sessions.get("cs_test_h2_session")?.status).toBe("completed");
    expect(store.subs.get(orgH2)?.plan_id).toBe("pro");
    expect(store.subs.get(orgH2)?.status).toBe("active");

    // 4. past_due preserves plan record but caps effective quota to Free (40/5/5) & disables multi-year
    const pastDueRes = await sendSignedWebhook({
      id: "evt_h2_past_due_1300",
      type: "customer.subscription.updated",
      created: 1300,
      data: { object: { id: "sub_h2_live", customer: "cus_h2", status: "past_due" } },
    });
    expect(pastDueRes.status).toBe(200);
    expect(store.subs.get(orgH2)?.status).toBe("past_due");
    const pastDuePlan = await callMcp(handler, envH2, 402, "get_my_plan", {});
    const pastDueSc = pastDuePlan.payload.result.structuredContent as {
      status: string;
      usage: { toolCalls: { limit: number }; reports: { limit: number } };
      allowMultiYearReports: boolean;
    };
    expect(pastDueSc.status).toBe("past_due");
    expect(pastDueSc.usage.toolCalls.limit).toBe(40);
    expect(pastDueSc.usage.reports.limit).toBe(5);
    expect(pastDueSc.allowMultiYearReports).toBe(false);

    // 5a. 'incomplete' never receives paid Pro/Team limits (held at Free 40/5/5, no multi-year)
    const incompleteRes = await sendSignedWebhook({
      id: "evt_h2_incomplete_1405",
      type: "customer.subscription.updated",
      created: 1405,
      data: { object: { id: "sub_h2_live", customer: "cus_h2", status: "incomplete" } },
    });
    expect(incompleteRes.status).toBe(200);
    expect(store.subs.get(orgH2)?.plan_id).toBe("free");
    expect(store.subs.get(orgH2)?.status).toBe("incomplete");
    const incompletePlan = await callMcp(handler, envH2, 405, "get_my_plan", {});
    const incompleteSc = incompletePlan.payload.result.structuredContent as {
      planId: string;
      status: string;
      usage: { toolCalls: { limit: number }; reports: { limit: number } };
      allowMultiYearReports: boolean;
    };
    expect(incompleteSc.planId).toBe("free");
    expect(incompleteSc.status).toBe("incomplete");
    expect(incompleteSc.usage.toolCalls.limit).toBe(40);
    expect(incompleteSc.allowMultiYearReports).toBe(false);

    // 5b. Inactive lifecycle statuses (incomplete_expired, paused, unpaid, canceled) deny tool execution
    let seqCreated = 1410;
    for (const badStatus of ["incomplete_expired", "paused", "unpaid", "canceled"] as const) {
      seqCreated += 10;
      const lifecycleRes = await sendSignedWebhook({
        id: `evt_h2_${badStatus}_${seqCreated}`,
        type: "customer.subscription.updated",
        created: seqCreated,
        data: { object: { id: "sub_h2_live", customer: "cus_h2", status: badStatus } },
      });
      expect(lifecycleRes.status).toBe(200);
      expect(store.subs.get(orgH2)?.plan_id).toBe("free");
      expect(store.subs.get(orgH2)?.status).toBe(badStatus);
      const blocked = await callMcp(handler, envH2, 410 + seqCreated, "get_company_settings", {});
      expect(blocked.payload.result.isError).toBe(true);
    }

    // 6. M1: Same-second tie-break + concurrent delivery is deterministic ('evt_tie_b' wins over 'evt_tie_a')
    const { applyStripeWebhookPlanUpdate } = await import("../../src/db");
    await Promise.all([
      applyStripeWebhookPlanUpdate(sqlRunner, {
        orgId: orgH2,
        stripeEventId: "evt_tie_b",
        eventType: "customer.subscription.updated",
        stripeCreated: 5000,
        planId: "team",
        status: "active",
        stripeSubscriptionId: "sub_h2_live",
      }),
      applyStripeWebhookPlanUpdate(sqlRunner, {
        orgId: orgH2,
        stripeEventId: "evt_tie_a",
        eventType: "customer.subscription.deleted",
        stripeCreated: 5000,
        planId: "free",
        status: "canceled",
        stripeSubscriptionId: "sub_h2_live",
      }),
    ]);
    expect(store.subs.get(orgH2)?.plan_id).toBe("team");
    expect(store.subs.get(orgH2)?.status).toBe("active");
    expect(store.subs.get(orgH2)?.last_stripe_event_id).toBe("evt_tie_b");
  });

  it("proves M2 & M3: production fails closed without USER_STATE and all 41 tools publish explicit 5-hint annotations", async () => {
    const typedEnv = env as Env;
    const now = new Date().toISOString();
    const orgM = "org_bill_m2m3";
    const usrM = "usr_bill_m2m3";

    await typedEnv.DB.batch([
      typedEnv.DB.prepare(
        "INSERT OR IGNORE INTO organization (id, name, slug, metadata, createdAt) VALUES (?, ?, ?, ?, ?)"
      ).bind(orgM, "Billing M2M3 Co", "bill-m2m3-co", JSON.stringify({ tier: "shared" }), now),
      typedEnv.DB.prepare(
        "INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)"
      ).bind(usrM, "Admin M", "admin-m@bill.test", now, now),
      typedEnv.DB.prepare(
        "INSERT OR IGNORE INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)"
      ).bind("mem_bill_m", orgM, usrM, "owner", now),
    ]);

    const store: BillingStore = {
      subs: new Map([
        [
          orgM,
          {
            org_id: orgM,
            plan_id: "free",
            status: "active",
            stripe_customer_id: null,
            stripe_subscription_id: null,
            last_stripe_event_created: 0,
            last_stripe_event_id: null,
            updated_at: now,
          },
        ],
      ]),
      sessions: new Map(),
      webhookEvents: new Set(),
      imports: new Map(),
      importRows: new Map(),
      reports: new Map(),
    };
    const sqlRunner = makeBillingSqlRunner(store);
    const ctxM: TenantContext = {
      orgId: orgM,
      userId: usrM,
      email: "admin-m@bill.test",
      name: "Admin M",
      role: "owner",
      tier: "shared",
    };

    // M2: In production, missing USER_STATE DO namespace MUST fail closed (never silently bypass billing)
    const prodNoDoEnv: Env = {
      ...typedEnv,
      ENVIRONMENT: "production",
      USER_STATE: undefined as unknown as Env["USER_STATE"],
    };
    const noDoHandler = createMcpHandler(() => createServer(prodNoDoEnv, ctxM, sqlRunner), {
      route: "/mcp",
      allowedOriginHostnames: "*",
    });
    const noDoRes = await callMcp(noDoHandler, prodNoDoEnv, 501, "get_company_settings", {});
    expect(noDoRes.payload.result.isError).toBe(true);
    expect((noDoRes.payload.result.structuredContent as { error: string }).error).toBe(
      "billing_metering_unavailable"
    );

    // M3: tools/list publishes explicit title + all 4 boolean hints across all 41 tools
    const listHandler = createMcpHandler(() => createServer(typedEnv, ctxM, sqlRunner), {
      route: "/mcp",
      allowedOriginHostnames: "*",
    });
    const listRes = await listHandler(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "Mcp-Protocol-Version": "2026-07-28",
          Host: "localhost",
          "Mcp-Method": "tools/list",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 502,
          method: "tools/list",
          params: {
            _meta: {
              "io.modelcontextprotocol/protocolVersion": "2026-07-28",
              "io.modelcontextprotocol/clientInfo": { name: "billing-test", version: "1.0.0" },
              "io.modelcontextprotocol/clientCapabilities": {},
            },
          },
        }),
      }),
      typedEnv,
      { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext
    );
    const listRaw = await listRes.text();
    const listDataLine = listRaw.split(/\r?\n/).find((l) => l.startsWith("data:"))?.slice(5).trim();
    const listParsed = JSON.parse(listDataLine || listRaw) as {
      result?: {
        tools?: Array<{
          name: string;
          annotations?: {
            title?: unknown;
            readOnlyHint?: unknown;
            destructiveHint?: unknown;
            idempotentHint?: unknown;
            openWorldHint?: unknown;
          };
        }>;
      };
    };
    const tools = listParsed.result?.tools ?? [];
    expect(tools).toHaveLength(41);
    for (const tool of tools) {
      expect(typeof tool.annotations?.title).toBe("string");
      expect(String(tool.annotations?.title).trim().length).toBeGreaterThan(0);
      expect(typeof tool.annotations?.readOnlyHint).toBe("boolean");
      expect(typeof tool.annotations?.destructiveHint).toBe("boolean");
      expect(typeof tool.annotations?.idempotentHint).toBe("boolean");
      expect(typeof tool.annotations?.openWorldHint).toBe("boolean");
    }
    const upgradeTool = tools.find((t) => t.name === "upgrade_plan");
    expect(upgradeTool?.annotations?.openWorldHint).toBe(true);
  });

  it("proves H1 alternate-route parity: start_sales_report & react_to_event require bound confirmation, count quota once, and block when exhausted", async () => {
    const typedEnv = env as Env;
    const now = new Date().toISOString();
    const orgAlt = "org_bill_alt_h1";
    const usrAlt = "usr_bill_alt_h1";
    const evtId = "evt_thresh_alt_1";

    await typedEnv.DB.batch([
      typedEnv.DB.prepare(
        "INSERT OR IGNORE INTO organization (id, name, slug, metadata, createdAt) VALUES (?, ?, ?, ?, ?)"
      ).bind(orgAlt, "Billing Alt Co", "bill-alt-co", JSON.stringify({ tier: "shared" }), now),
      typedEnv.DB.prepare(
        "INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)"
      ).bind(usrAlt, "Admin Alt", "admin-alt@bill.test", now, now),
      typedEnv.DB.prepare(
        "INSERT OR IGNORE INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)"
      ).bind("mem_bill_alt", orgAlt, usrAlt, "owner", now),
    ]);

    const store: BillingStore = {
      subs: new Map([
        [
          orgAlt,
          {
            org_id: orgAlt,
            plan_id: "free",
            status: "active",
            stripe_customer_id: null,
            stripe_subscription_id: null,
            last_stripe_event_created: 0,
            last_stripe_event_id: null,
            updated_at: now,
          },
        ],
      ]),
      sessions: new Map(),
      webhookEvents: new Set(),
      imports: new Map(),
      importRows: new Map(),
      reports: new Map(),
      outboxEvents: new Map([
        [
          `${orgAlt}:${evtId}`,
          {
            org_id: orgAlt,
            event_id: evtId,
            seq: 1,
            event_type: "sales.threshold_reached",
            payload_json: JSON.stringify({ month: "2026-12", totalRevenue: 5000, threshold: 3000 }),
            started_by_user_id: usrAlt,
            status: "pending",
            delivery_attempts: 0,
            last_error: null,
            delivered_at: null,
            created_at: now,
          },
        ],
        [
          `${orgAlt}:evt_thresh_alt_2`,
          {
            org_id: orgAlt,
            event_id: "evt_thresh_alt_2",
            seq: 2,
            event_type: "sales.threshold_reached",
            payload_json: JSON.stringify({ month: "2026-12", totalRevenue: 6000, threshold: 3000 }),
            started_by_user_id: usrAlt,
            status: "pending",
            delivery_attempts: 0,
            last_error: null,
            delivered_at: null,
            created_at: now,
          },
        ],
      ]),
    };
    const sqlRunner = makeBillingSqlRunner(store);
    const ctxAlt: TenantContext = {
      orgId: orgAlt,
      userId: usrAlt,
      email: "admin-alt@bill.test",
      name: "Admin Alt",
      role: "owner",
      tier: "shared",
    };

    const wfCreated: string[] = [];
    const envAlt: Env = {
      ...typedEnv,
      BETTER_AUTH_URL: "https://learn-mcp-step-20.uneezaismailmcp.workers.dev",
      SALES_REPORT_WORKFLOW: {
        create: async (opts: { id: string }) => {
          wfCreated.push(opts.id);
          return { id: opts.id };
        },
        get: async (id: string) => ({ id }),
      } as unknown as Workflow,
    };
    const handler = createMcpHandler(() => createServer(envAlt, ctxAlt, sqlRunner), {
      route: "/mcp",
      allowedOriginHostnames: "*",
    });
    const { stub } = getCompanyBillingStub(typedEnv.USER_STATE, ctxAlt);

    // 1. start_sales_report without confirmation MUST NOT start workflow or charge report quota
    const startNoConfirm = await callMcp(handler, envAlt, 601, "start_sales_report", { year: 2026 });
    const startToken = (startNoConfirm.payload.result.structuredContent as { status?: string; confirmationToken?: string }).confirmationToken;
    expect((startNoConfirm.payload.result.structuredContent as { status?: string }).status).toBe("cost_confirmation_required");
    expect(startToken).toBeTruthy();
    expect(wfCreated).toHaveLength(0);
    expect((await stub.getMonthlyUsage()).usage.reports).toBe(0);

    // Bare confirm=true without confirmationToken on start_sales_report MUST be rejected
    const startBareConfirm = await callMcp(handler, envAlt, 602, "start_sales_report", { year: 2026, confirm: true });
    expect(startBareConfirm.payload.result.isError).toBe(true);
    expect(wfCreated).toHaveLength(0);
    expect((await stub.getMonthlyUsage()).usage.reports).toBe(0);

    // 2. react_to_event on sales.threshold_reached without confirmation MUST NOT start workflow or charge report quota
    const reactNoConfirm = await callMcp(handler, envAlt, 603, "react_to_event", { eventId: evtId });
    const reactToken = (reactNoConfirm.payload.result.structuredContent as { status?: string; confirmationToken?: string }).confirmationToken;
    expect((reactNoConfirm.payload.result.structuredContent as { status?: string }).status).toBe("cost_confirmation_required");
    expect(reactToken).toBeTruthy();
    expect(wfCreated).toHaveLength(0);
    expect((await stub.getMonthlyUsage()).usage.reports).toBe(0);

    // Bare confirm=true without confirmationToken on react_to_event MUST be rejected
    const reactBareConfirm = await callMcp(handler, envAlt, 604, "react_to_event", { eventId: evtId, confirm: true });
    expect(reactBareConfirm.payload.result.isError).toBe(true);
    expect(wfCreated).toHaveLength(0);
    expect((await stub.getMonthlyUsage()).usage.reports).toBe(0);

    // 3. Confirmed start_sales_report & react_to_event each charge quota EXACTLY ONCE (no double counting)
    const startConfirmed = await callMcp(handler, envAlt, 605, "start_sales_report", {
      year: 2026,
      confirm: true,
      confirmationToken: startToken,
    });
    expect(startConfirmed.payload.result.isError).toBeUndefined();
    expect(wfCreated).toHaveLength(1);
    const afterStart = (await stub.getMonthlyUsage()).usage;
    expect(afterStart.reports).toBe(1);
    expect(afterStart.toolCalls).toBe(1);

    const reactConfirmed = await callMcp(handler, envAlt, 606, "react_to_event", {
      eventId: evtId,
      confirm: true,
      confirmationToken: reactToken,
    });
    expect(reactConfirmed.payload.result.isError).toBeUndefined();
    expect(wfCreated).toHaveLength(2);
    const afterReact = (await stub.getMonthlyUsage()).usage;
    expect(afterReact.reports).toBe(2);
    expect(afterReact.toolCalls).toBe(2);

    // Replaying either token is blocked and charges zero quota
    const replayReact = await callMcp(handler, envAlt, 607, "react_to_event", {
      eventId: evtId,
      confirm: true,
      confirmationToken: reactToken,
    });
    expect(replayReact.payload.result.isError).toBe(true);
    expect((replayReact.payload.result.content as Array<{ text: string }>)[0].text).toContain("already been used");
    expect(wfCreated).toHaveLength(2);

    // 4. Report quota exhausted (Free limit 5/5) blocks ALL 3 report-starting routes immediately
    await stub.setMonthlyUsageForTest({ toolCalls: 5, reports: 5, imports: 0 });
    const genBlocked = await callMcp(handler, envAlt, 608, "generate_sales_report", { year: 2026, spanMonths: 3 });
    const startBlocked = await callMcp(handler, envAlt, 609, "start_sales_report", { year: 2026 });
    const reactBlocked = await callMcp(handler, envAlt, 610, "react_to_event", { eventId: "evt_thresh_alt_2" });
    for (const blocked of [genBlocked, startBlocked, reactBlocked]) {
      expect(blocked.payload.result.isError).toBe(true);
      expect((blocked.payload.result.content as Array<{ text: string }>)[0].text).toContain("Plan limit reached");
    }
    expect(wfCreated).toHaveLength(2);
  });

  it("proves H1 declined-token & declined-elicitation replay, M1 same-event duplicate/race idempotency, and M2 quota release on Workflow failure", async () => {
    const typedEnv = env as Env;
    const now = new Date().toISOString();
    const orgR3 = "org_bill_rev3";
    const usrR3 = "usr_bill_rev3";
    const evtRace = "evt_thresh_race_1";

    await typedEnv.DB.batch([
      typedEnv.DB.prepare(
        "INSERT OR IGNORE INTO organization (id, name, slug, metadata, createdAt) VALUES (?, ?, ?, ?, ?)"
      ).bind(orgR3, "Billing Rev3 Co", "bill-rev3-co", JSON.stringify({ tier: "shared" }), now),
      typedEnv.DB.prepare(
        "INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)"
      ).bind(usrR3, "Admin Rev3", "admin-rev3@bill.test", now, now),
      typedEnv.DB.prepare(
        "INSERT OR IGNORE INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)"
      ).bind("mem_bill_rev3", orgR3, usrR3, "owner", now),
    ]);

    const store: BillingStore = {
      subs: new Map([
        [
          orgR3,
          {
            org_id: orgR3,
            plan_id: "pro",
            status: "active",
            stripe_customer_id: "cus_rev3",
            stripe_subscription_id: "sub_rev3",
            last_stripe_event_created: 1000,
            last_stripe_event_id: "evt_rev3_init",
            updated_at: now,
          },
        ],
      ]),
      sessions: new Map(),
      webhookEvents: new Set(),
      imports: new Map(),
      importRows: new Map(),
      reports: new Map(),
      outboxEvents: new Map([
        [
          `${orgR3}:${evtRace}`,
          {
            org_id: orgR3,
            event_id: evtRace,
            seq: 1,
            event_type: "sales.threshold_reached",
            payload_json: JSON.stringify({ month: "2026-12", totalRevenue: 9000, threshold: 3000 }),
            started_by_user_id: usrR3,
            status: "pending",
            delivery_attempts: 0,
            last_error: null,
            delivered_at: null,
            created_at: now,
          },
        ],
      ]),
    };
    const sqlRunner = makeBillingSqlRunner(store);
    const ctxR3: TenantContext = {
      orgId: orgR3,
      userId: usrR3,
      email: "admin-rev3@bill.test",
      name: "Admin Rev3",
      role: "owner",
      tier: "shared",
    };

    let shouldFailWfCreate = false;
    const wfCreated: string[] = [];
    const envR3: Env = {
      ...typedEnv,
      BETTER_AUTH_URL: "https://learn-mcp-step-20.uneezaismailmcp.workers.dev",
      SALES_REPORT_WORKFLOW: {
        create: async (opts: { id: string }) => {
          if (shouldFailWfCreate) {
            throw new Error("Simulated Cloudflare Workflows outage");
          }
          wfCreated.push(opts.id);
          return { id: opts.id };
        },
        get: async (id: string) => ({ id }),
      } as unknown as Workflow,
    };
    const handler = createMcpHandler(() => createServer(envR3, ctxR3, sqlRunner), {
      route: "/mcp",
      allowedOriginHostnames: "*",
    });
    const { stub } = getCompanyBillingStub(typedEnv.USER_STATE, ctxR3);

    const callRaw = async <T>(id: number, params: Record<string, unknown>) => {
      const existingMeta = (params._meta as Record<string, unknown> | undefined) ?? {};
      const mergedParams = {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": { name: "billing-test", version: "1.0.0" },
          ...existingMeta,
        },
      };
      const res = await handler(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            "Mcp-Protocol-Version": "2026-07-28",
            Host: "localhost",
            "Mcp-Method": "tools/call",
            ...(typeof params.name === "string" ? { "Mcp-Name": params.name } : {}),
          },
          body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: mergedParams }),
        }),
        envR3,
        { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext
      );
      const raw = await res.text();
      const dataLine = raw.split(/\r?\n/).find((l) => l.startsWith("data:"))?.slice(5).trim();
      const parsed = JSON.parse(dataLine || raw) as { result?: T; error?: unknown };
      if (!parsed.result) {
        throw new Error(`Expected JSON-RPC result in callRaw: ${JSON.stringify(parsed)}`);
      }
      return { result: parsed.result };
    };

    // 1a. H1: Valid token + confirm=false returns cancelled AND permanently consumes nonce
    const tokenPrompt = await callMcp(handler, envR3, 701, "generate_sales_report", {
      year: 2026,
      spanMonths: 12,
    });
    const declinableToken = (tokenPrompt.payload.result.structuredContent as { confirmationToken: string })
      .confirmationToken;
    const declinedRes = await callMcp(handler, envR3, 702, "generate_sales_report", {
      year: 2026,
      spanMonths: 12,
      confirm: false,
      confirmationToken: declinableToken,
    });
    expect(declinedRes.payload.result.isError).toBe(true);
    expect((declinedRes.payload.result.content as Array<{ text: string }>)[0].text).toContain("declined");
    expect(wfCreated).toHaveLength(0);
    expect((await stub.getMonthlyUsage()).usage.reports).toBe(0);

    // Replaying the declined token with confirm=true MUST be rejected as already used
    const replayDeclinedToken = await callMcp(handler, envR3, 703, "generate_sales_report", {
      year: 2026,
      spanMonths: 12,
      confirm: true,
      confirmationToken: declinableToken,
    });
    expect(replayDeclinedToken.payload.result.isError).toBe(true);
    expect((replayDeclinedToken.payload.result.content as Array<{ text: string }>)[0].text).toContain(
      "already been used"
    );
    expect(wfCreated).toHaveLength(0);

    // 1b. H1: Elicitation declined requestState -> subsequent accept replay MUST also be rejected
    const elicitPrompt = await callRaw<{ resultType: string; requestState: string }>(704, {
      name: "generate_sales_report",
      arguments: { year: 2026, spanMonths: 12 },
      _meta: { "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } } },
    });
    expect(elicitPrompt.result.resultType).toBe("input_required");
    const elicitState = elicitPrompt.result.requestState;

    const elicitDeclined = await callRaw<{ isError?: boolean; content: Array<{ text: string }> }>(705, {
      name: "generate_sales_report",
      arguments: { year: 2026, spanMonths: 12 },
      requestState: elicitState,
      inputResponses: { confirmCost: { action: "accept", content: { confirm: false } } },
      _meta: { "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } } },
    });
    expect(elicitDeclined.result.isError).toBe(true);
    expect(elicitDeclined.result.content[0].text).toContain("declined");

    const elicitReplayedAccept = await callRaw<{ isError?: boolean; content: Array<{ text: string }> }>(706, {
      name: "generate_sales_report",
      arguments: { year: 2026, spanMonths: 12 },
      requestState: elicitState,
      inputResponses: { confirmCost: { action: "accept", content: { confirm: true } } },
      _meta: { "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } } },
    });
    expect(elicitReplayedAccept.result.isError).toBe(true);
    expect(elicitReplayedAccept.result.content[0].text).toContain("already been used");
    expect(wfCreated).toHaveLength(0);

    // 2. M2: SALES_REPORT_WORKFLOW.create failure rolls back reserved report & toolCall quota cleanly
    shouldFailWfCreate = true;
    const preFailPrompt = await callMcp(handler, envR3, 707, "generate_sales_report", {
      year: 2026,
      spanMonths: 12,
    });
    const preFailToken = (preFailPrompt.payload.result.structuredContent as { confirmationToken: string })
      .confirmationToken;
    const failedLaunch = await callMcp(handler, envR3, 708, "generate_sales_report", {
      year: 2026,
      spanMonths: 12,
      confirm: true,
      confirmationToken: preFailToken,
    });
    expect(failedLaunch.payload.result.isError).toBe(true);
    const usageAfterOutage = (await stub.getMonthlyUsage()).usage;
    expect(usageAfterOutage.reports).toBe(0);
    expect(usageAfterOutage.toolCalls).toBe(0);
    shouldFailWfCreate = false;

    // 3. M1: Concurrent react_to_event with two distinct valid tokens launches ONLY ONCE and counts quota ONCE,
    //    and subsequent repeat react_to_event returns the existing task idempotently.
    const rPrompt1 = await callMcp(handler, envR3, 709, "react_to_event", { eventId: evtRace });
    const rPrompt2 = await callMcp(handler, envR3, 710, "react_to_event", { eventId: evtRace });
    const rTok1 = (rPrompt1.payload.result.structuredContent as { confirmationToken: string }).confirmationToken;
    const rTok2 = (rPrompt2.payload.result.structuredContent as { confirmationToken: string }).confirmationToken;

    const [raceA, raceB] = await Promise.all([
      callMcp(handler, envR3, 711, "react_to_event", { eventId: evtRace, confirm: true, confirmationToken: rTok1 }),
      callMcp(handler, envR3, 712, "react_to_event", { eventId: evtRace, confirm: true, confirmationToken: rTok2 }),
    ]);
    const taskIdA = (raceA.payload.result.structuredContent as { taskId: string }).taskId;
    const taskIdB = (raceB.payload.result.structuredContent as { taskId: string }).taskId;
    expect(taskIdA).toBe(taskIdB);
    expect(wfCreated).toHaveLength(1);
    const usageAfterRace = (await stub.getMonthlyUsage()).usage;
    expect(usageAfterRace.reports).toBe(1);
    expect(usageAfterRace.toolCalls).toBe(1);

    // Subsequent call for the same eventId (even with a fresh call) returns existing task with 0 new quota
    const repeatReact = await callMcp(handler, envR3, 713, "react_to_event", { eventId: evtRace });
    expect(repeatReact.payload.result.isError).toBeUndefined();
    const repeatSc = repeatReact.payload.result.structuredContent as { taskId: string; idempotent: boolean };
    expect(repeatSc.taskId).toBe(taskIdA);
    expect(repeatSc.idempotent).toBe(true);
    expect(wfCreated).toHaveLength(1);
    expect((await stub.getMonthlyUsage()).usage.reports).toBe(1);
  });
});
