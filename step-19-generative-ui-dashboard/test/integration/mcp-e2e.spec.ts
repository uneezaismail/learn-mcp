import { env } from "cloudflare:test";
import { createMcpHandler } from "agents/mcp/server";
import { beforeAll, describe, expect, it } from "vitest";
import authMigrationSql from "../../migrations/0001_better_auth.sql?raw";
import ssoMigrationSql from "../../migrations/0002_sso.sql?raw";
import { resolveTenantContext } from "../../src/auth";
import { type SqlRunner } from "../../src/db";
import worker, { ORDERS_TABLE_URI, createServer, type Env } from "../../src/index";
import type { TenantContext } from "../../src/tenant";

const MCP_HEADERS = {
  "Content-Type": "application/json",
  Accept: "application/json, text/event-stream",
  "Mcp-Protocol-Version": "2026-07-28",
  Host: "localhost",
};

const MODERN_META = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "step17-e2e-client", version: "1.0.0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

function encodeMcpName(value: string): string {
  if (/^[A-Za-z0-9_.-]+$/.test(value)) return value;
  const bytes = new TextEncoder().encode(value);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return `=?base64?${btoa(bin)}?=`;
}

async function callMcp<T>(
  handler: ReturnType<typeof createMcpHandler>,
  workerEnv: Env,
  id: number,
  method: string,
  params: Record<string, unknown> = {}
): Promise<{ status: number; payload: T }> {
  const headers: Record<string, string> = { ...MCP_HEADERS, "Mcp-Method": method };
  if (typeof params.name === "string") headers["Mcp-Name"] = encodeMcpName(params.name);
  else if (typeof params.uri === "string") headers["Mcp-Name"] = encodeMcpName(params.uri);

  const res = await handler(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id,
        method,
        params: { ...params, _meta: MODERN_META },
      }),
    }),
    workerEnv,
    { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext
  );
  const raw = await res.text();
  const dataLine = raw
    .split(/\r?\n/)
    .find((l) => l.startsWith("data:"))
    ?.slice("data:".length)
    .trim();
  return { status: res.status, payload: JSON.parse(dataLine || raw) as T };
}

beforeAll(async () => {
  for (const sql of [authMigrationSql, ssoMigrationSql]) {
    const statements = sql
      .split(/;\s*(?:\r?\n|$)/)
      .map((s: string) => s.trim())
      .filter((s: string) => s.length > 0);
    for (const stmt of statements) {
      await (env as Env).DB.prepare(stmt).run();
    }
  }
});

describe("Step 19 Integration Tests: Auth Sign-Up & Two-User MCP Protocol Isolation", () => {
  it("exposes /health observability metadata and enforces HTTP 401 on unauthenticated /mcp", async () => {
    const typedEnv = {
      ...(env as Env),
      ENVIRONMENT: "dev",
      BETTER_AUTH_URL: "https://learn-mcp-step-19.workers.dev",
      BETTER_AUTH_SECRET: "step19-e2e-auth-secret-32-chars-min",
    };
    const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;

    const healthRes = await worker.fetch(new Request("https://learn-mcp-step-19.workers.dev/health"), typedEnv, ctx);
    expect(healthRes.status).toBe(200);
    const health = (await healthRes.json()) as {
      name: string;
      environment: string;
      version: string;
      observability: { structuredLogs: string; traces: string; spans: string[] };
    };
    expect(health.name).toBe("learn-mcp-step-19");
    expect(health.environment).toBe("dev");
    expect(health.version).toBe("1.0.0");
    expect(health.observability.structuredLogs).toBe("mcp.tool.call");
    expect(health.observability.traces).toBe("tracing.enterSpan");

    const unauthMcp = await worker.fetch(
      new Request("https://learn-mcp-step-19.workers.dev/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
      typedEnv,
      ctx
    );
    expect(unauthMcp.status).toBe(401);
  });

  it("signs up two independent users via Better Auth HTTP API and isolates MCP tools, drafts, and resources", async () => {
    const typedEnv = {
      ...(env as Env),
      BETTER_AUTH_URL: "https://learn-mcp-step-19.workers.dev",
      BETTER_AUTH_SECRET: "step19-e2e-auth-secret-32-chars-min",
      REQUEST_STATE_SECRET: "step19-e2e-req-state-secret-32chars",
    };
    const execCtx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
    const suffix = crypto.randomUUID().slice(0, 8);

    const signUp = async (name: string, email: string) => {
      const signUpEnv = { ...typedEnv, HYPERDRIVE: undefined, DATABASE_URL: undefined };
      const res = await worker.fetch(
        new Request("https://learn-mcp-step-19.workers.dev/api/auth/sign-up/email", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "https://learn-mcp-step-19.workers.dev",
          },
          body: JSON.stringify({ name, email, password: "PassWord#123456" }),
        }),
        signUpEnv,
        execCtx
      );
      expect(res.status).toBe(200);
      const data = (await res.json()) as { user: { id: string; email: string } };
      return data.user;
    };

    const userA = await signUp("Alice E2E", `alice-${suffix}@e2e.test`);
    const userB = await signUp("Bob E2E", `bob-${suffix}@e2e.test`);

    const resolvedA = await resolveTenantContext(typedEnv, userA.id, undefined);
    const resolvedB = await resolveTenantContext(typedEnv, userB.id, undefined);
    expect("error" in resolvedA).toBe(false);
    expect("error" in resolvedB).toBe(false);
    const tenantA = resolvedA as TenantContext;
    const tenantB = resolvedB as TenantContext;
    expect(tenantA.orgId).not.toBe(tenantB.orgId);

    const ordersDb = [
      {
        org_id: tenantA.orgId,
        order_id: "ORD-E2E-A1",
        order_date: "2026-12-06",
        status: "pending",
        customer_id: "cust_kf",
        customer_name: "Karachi Foods",
        city: "Karachi",
        order_total: 84,
      },
      {
        org_id: tenantB.orgId,
        order_id: "ORD-E2E-B1",
        order_date: "2026-12-06",
        status: "completed",
        customer_id: "cust_lm",
        customer_name: "Lahore Mart",
        city: "Lahore",
        order_total: 100,
      },
    ];

    let activeTenant = "";
    const scopedSql: SqlRunner = async (query, params = []) => {
      if (query.includes("set_config('app.tenant_id'")) {
        activeTenant = String(params[0] ?? "");
        return [];
      }
      if (query.includes("FROM public.customers") && query.includes("customer_id = $2")) {
        return [{ customer_id: String(params[1]), name: "Karachi Foods" }];
      }
      if (query.includes("FROM public.products") && (query.includes("product_id = ANY") || query.includes("product_id = $2"))) {
        return [{ product_id: "prod_rice", name: "Basmati Rice 5kg", catalog_price: 21 }];
      }
      if (query.includes("FROM public.orders o") && query.includes("o.order_id = $2")) {
        return ordersDb.filter((o) => o.org_id === activeTenant && o.order_id === String(params[1]));
      }
      if (query.includes("FROM public.order_items oi")) {
        return [{ line_no: 1, product_id: "prod_rice", product_name: "Basmati Rice 5kg", quantity: 4, unit_price: 21, line_total: 84 }];
      }
      if (query.includes("FROM public.orders o")) {
        return ordersDb
          .filter((o) => o.org_id === activeTenant)
          .map((o) => ({ ...o, item_count: 1 }));
      }
      return [];
    };

    const handlerA = createMcpHandler(() => createServer(typedEnv, tenantA, scopedSql), {
      route: "/mcp",
      allowedOriginHostnames: "*",
    });
    const handlerB = createMcpHandler(() => createServer(typedEnv, tenantB, scopedSql), {
      route: "/mcp",
      allowedOriginHostnames: "*",
    });

    // User A sees only A's orders and loads OrdersTable MCP App widget HTML
    const listA = await callMcp<{ result: { structuredContent: { orders: Array<{ order_id: string }> } } }>(
      handlerA,
      typedEnv,
      1,
      "tools/call",
      { name: "list_orders", arguments: {} }
    );
    expect(listA.payload.result, JSON.stringify(listA.payload)).toBeDefined();
    expect(listA.payload.result.structuredContent.orders.map((o) => o.order_id)).toEqual(["ORD-E2E-A1"]);

    const widgetRes = await callMcp<{ result: { contents: Array<{ text: string }> } }>(
      handlerA,
      typedEnv,
      2,
      "resources/read",
      { uri: ORDERS_TABLE_URI }
    );
    expect(widgetRes.payload.result, JSON.stringify(widgetRes.payload)).toBeDefined();
    expect(widgetRes.payload.result.contents[0].text).toContain("Stockroom Orders Table");

    // User A adds a draft -> User B's view_draft sees null!
    const addA = await callMcp<{ result: { isError?: boolean } }>(handlerA, typedEnv, 3, "tools/call", {
      name: "add_to_draft",
      arguments: {
        customerId: "cust_kf",
        items: [{ productId: "prod_rice", quantity: 2 }],
      },
    });
    expect(addA.payload.result.isError).toBeUndefined();

    const draftB = await callMcp<{ result: { structuredContent: { draft: unknown } } }>(
      handlerB,
      typedEnv,
      4,
      "tools/call",
      { name: "view_draft", arguments: {} }
    );
    expect(draftB.payload.result, JSON.stringify(draftB.payload)).toBeDefined();
    expect(draftB.payload.result.structuredContent.draft).toBeNull();

    // User B tries User A's order URI and tool ID -> refused without leaking existence
    const crossOrderTool = await callMcp<{ result: { isError: boolean; content: Array<{ text: string }> } }>(
      handlerB,
      typedEnv,
      5,
      "tools/call",
      { name: "get_order", arguments: { orderId: "ORD-E2E-A1" } }
    );
    expect(crossOrderTool.payload.result.isError).toBe(true);
    expect(crossOrderTool.payload.result.content[0].text).toContain("Not found");

    const crossUri = await callMcp<{ error?: { message: string } }>(
      handlerB,
      typedEnv,
      6,
      "resources/read",
      { uri: "order://ORD-E2E-A1" }
    );
    expect(crossUri.payload.error).toBeDefined();

    // Same-company two-user isolation: User C (member in Company A) cannot see User A's draft and receives 403 on admin tools
    const nowIso = new Date().toISOString();
    const userCId = `usr_c_${suffix}`;
    await typedEnv.DB.batch([
      typedEnv.DB.prepare("INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)").bind(
        userCId, "Charlie Member", `charlie-${suffix}@e2e.test`, nowIso, nowIso
      ),
      typedEnv.DB.prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'member', ?)").bind(
        `mem_c_${suffix}`, tenantA.orgId, userCId, nowIso
      ),
    ]);
    const resolvedC = await resolveTenantContext(typedEnv, userCId, tenantA.orgId);
    expect("error" in resolvedC).toBe(false);
    const tenantC = resolvedC as TenantContext;
    expect(tenantC.role).toBe("member");

    const handlerC = createMcpHandler(() => createServer(typedEnv, tenantC, scopedSql), {
      route: "/mcp",
      allowedOriginHostnames: "*",
    });
    const draftC = await callMcp<{ result: { structuredContent: { draft: unknown } } }>(
      handlerC,
      typedEnv,
      7,
      "tools/call",
      { name: "view_draft", arguments: {} }
    );
    expect(draftC.payload.result.structuredContent.draft).toBeNull();

    const auditDeniedC = await callMcp<{ result: { isError: boolean; content: Array<{ text: string }> } }>(
      handlerC,
      typedEnv,
      8,
      "tools/call",
      { name: "get_audit_log", arguments: {} }
    );
    expect(auditDeniedC.payload.result.isError).toBe(true);
    expect(auditDeniedC.payload.result.content[0].text).toContain("Forbidden (403)");
  });
});
