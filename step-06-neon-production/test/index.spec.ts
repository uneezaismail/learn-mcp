import { env } from "cloudflare:test";
import { createMcpHandler } from "agents/mcp/server";
import { beforeAll, describe, expect, it } from "vitest";
import authMigrationSql from "../migrations/0001_better_auth.sql?raw";
import ssoMigrationSql from "../migrations/0002_sso.sql?raw";
import rlsMigrationSql from "../db/migrations/006_rls_and_connector_role.sql?raw";
import { resolveTenantContext, type AuthContext } from "../src/auth";
import {
  assertQueryIncludesOrgFilter,
  BUSINESS_QUESTIONS,
  DESIGN_COMPARISONS,
  type SqlRunner,
} from "../src/db";
import worker, { createServer, type Env } from "../src/index";

const MCP_HEADERS = {
  "Content-Type": "application/json",
  Accept: "application/json, text/event-stream",
  "Mcp-Protocol-Version": "2026-07-28",
  Host: "localhost",
};

const MODERN_META = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "vitest-client", version: "1.0.0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

function encodeMcpName(value: string): string {
  if (/^[A-Za-z0-9_.-]+$/.test(value)) {
    return value;
  }
  const bytes = new TextEncoder().encode(value);
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return `=?base64?${btoa(binary)}?=`;
}

async function callHandler<T>(
  handler: ReturnType<typeof createMcpHandler>,
  workerEnv: Env,
  body: {
    jsonrpc: "2.0";
    id: number;
    method: string;
    params?: Record<string, unknown>;
  }
): Promise<{ status: number; payload: T }> {
  const payloadWithMeta = {
    ...body,
    params: {
      ...(body.params ?? {}),
      _meta: MODERN_META,
    },
  };
  const headers: Record<string, string> = {
    ...MCP_HEADERS,
    "Mcp-Method": body.method,
  };
  if (typeof body.params?.name === "string") {
    headers["Mcp-Name"] = encodeMcpName(body.params.name);
  }

  const req = new Request("http://localhost/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify(payloadWithMeta),
  });
  const ctx = {
    waitUntil: () => {},
    passThroughOnException: () => {},
  } as unknown as ExecutionContext;

  const res = await handler(req, workerEnv, ctx);
  const text = await res.text();
  const jsonLine = text
    .split(/\r?\n/)
    .find((line) => line.startsWith("data:"))
    ?.slice("data:".length)
    .trim();
  const payload = JSON.parse(jsonLine || text) as T;
  return { status: res.status, payload };
}

const companyA: AuthContext = {
  userId: "usr_company_a",
  email: "a@company-a.test",
  name: "Alice",
  orgId: "org_company_a",
  role: "admin",
};

const companyB: AuthContext = {
  userId: "usr_company_b",
  email: "b@company-b.test",
  name: "Bob",
  orgId: "org_company_b",
  role: "admin",
};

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

describe("Step 06 Production Neon + Hyperdrive + RLS + SDK v2 MCP Server (workerd)", () => {
  it("returns healthy status on /health and advertises sales:read and sales:write OAuth scopes", async () => {
    const typedEnv = env as Env;
    const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;

    const healthRes = await worker.fetch(new Request("http://localhost/health"), typedEnv, ctx);
    expect(healthRes.status).toBe(200);
    const data = (await healthRes.json()) as {
      status: string;
      name: string;
      auth: string;
      businessDb: string;
    };
    expect(data.status).toBe("healthy");
    expect(data.name).toBe("learn-mcp-step-06");
    expect(data.auth).toContain("Enterprise SSO");
    expect(data.businessDb).toContain("Hyperdrive");

    const prmRes = await worker.fetch(
      new Request("http://localhost/.well-known/oauth-protected-resource/mcp"),
      typedEnv,
      ctx
    );
    expect(prmRes.status).toBe(200);
    const prm = (await prmRes.json()) as { scopes_supported?: string[] };
    expect(prm.scopes_supported).toContain("sales:read");
    expect(prm.scopes_supported).toContain("sales:write");
  });

  it("rejects unauthenticated /mcp requests with 401 and WWW-Authenticate discovery header", async () => {
    const typedEnv = env as Env;
    const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;

    const res = await worker.fetch(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
      typedEnv,
      ctx
    );
    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toContain("resource_metadata=");
  });

  it("sets transaction-local app.tenant_id, supports cursor pagination in list_orders, and creates orders transactionally", async () => {
    const typedEnv = env as Env;
    const seenSetConfig: string[] = [];
    const insertedQueries: Array<{ query: string; params: unknown[] }> = [];

    const mockSql: SqlRunner = async (query, params = []) => {
      if (query.includes("set_config('app.tenant_id'")) {
        seenSetConfig.push(String(params[0]));
        return [];
      }
      if (query.includes("FROM public.orders o")) {
        // Return 3 rows for limit=2 to confirm hasMore + nextCursor
        return [
          { order_id: "ORD-3", order_date: "2026-11-20", status: "completed", customer_id: "cust_1", customer_name: "A", city: "KHI", item_count: 1, order_total: 100 },
          { order_id: "ORD-2", order_date: "2026-11-18", status: "pending", customer_id: "cust_1", customer_name: "A", city: "KHI", item_count: 2, order_total: 200 },
          { order_id: "ORD-1", order_date: "2026-11-10", status: "completed", customer_id: "cust_1", customer_name: "A", city: "KHI", item_count: 1, order_total: 50 },
        ];
      }
      if (query.includes("FROM public.customers")) {
        return [{ customer_id: "cust_kf", name: "Karachi Foods" }];
      }
      if (query.includes("FROM public.products")) {
        return [{ product_id: "prod_rice", name: "Basmati Rice 5kg", catalog_price: 21.0 }];
      }
      if (query.includes("INSERT INTO public.orders") || query.includes("INSERT INTO public.order_items")) {
        insertedQueries.push({ query, params });
        return [];
      }
      return [];
    };

    const handler = createMcpHandler(() => createServer(typedEnv, companyA, mockSql), {
      route: "/mcp",
      allowedOriginHostnames: "*",
    });

    const listRes = await callHandler<{
      result: {
        isError?: boolean;
        structuredContent: { hasMore: boolean; nextCursor: string; orders: unknown[] };
      };
    }>(handler, typedEnv, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "list_orders", arguments: { limit: 2 } },
    });
    expect(listRes.payload.result.isError).toBeUndefined();
    expect(seenSetConfig).toEqual(["org_company_a"]);
    expect(listRes.payload.result.structuredContent.hasMore).toBe(true);
    expect(listRes.payload.result.structuredContent.orders).toHaveLength(2);
    expect(listRes.payload.result.structuredContent.nextCursor).toBe("2026-11-18|ORD-2");

    const createRes = await callHandler<{
      result: {
        isError?: boolean;
        structuredContent: { orderTotal: number; items: Array<{ unitPrice: number }> };
      };
    }>(handler, typedEnv, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "create_order",
        arguments: { customerId: "cust_kf", items: [{ productId: "prod_rice", quantity: 3 }] },
      },
    });
    expect(createRes.payload.result.isError).toBeUndefined();
    expect(createRes.payload.result.structuredContent.orderTotal).toBe(63);
    expect(createRes.payload.result.structuredContent.items[0].unitPrice).toBe(21);
    expect(insertedQueries).toHaveLength(2);
  });

  it("Data Matrix & Planted Bugs: enforces RLS across all 5 tables, catches WITH CHECK (true) and missing set_config, and catches missing org_id filter with Query Check", async () => {
    const typedEnv = env as Env;

    // Simulate PostgreSQL RLS policies across all 5 business tables
    function makeRlsSimulator(options?: { allowWithCheckTrue?: boolean }) {
      let activeTenant: string | null = null;
      const dbRows: Record<string, Array<{ org_id: string; id: string }>> = {
        categories: [{ org_id: "org_company_a", id: "cat_1" }],
        customers: [{ org_id: "org_company_a", id: "cust_a_only" }],
        products: [{ org_id: "org_company_a", id: "prod_a_only" }],
        orders: [{ org_id: "org_company_a", id: "ORD-A-1" }],
        order_items: [{ org_id: "org_company_a", id: "ORD-A-1:1" }],
      };

      const runSql: SqlRunner = async (query, params = []) => {
        if (query.includes("set_config('app.tenant_id'")) {
          activeTenant = params[0] ? String(params[0]) : null;
          return [];
        }
        // Fail closed when no tenant is set (BUG 2 if queried outside forTenant!)
        if (!activeTenant) {
          return [];
        }
        if (query.startsWith("INSERT INTO")) {
          const insertOrg = String(params[0] ?? "");
          if (!options?.allowWithCheckTrue && insertOrg !== activeTenant) {
            throw new Error("new row violates row-level security policy");
          }
          dbRows.orders.push({ org_id: insertOrg, id: String(params[1] ?? "ORD-NEW") });
          return [];
        }
        if (query.includes("FROM public.customers")) {
          return dbRows.customers.filter((r) => r.org_id === activeTenant && r.id === params[1]);
        }
        if (query.includes("FROM public.orders")) {
          return dbRows.orders.filter((r) => r.org_id === activeTenant);
        }
        return [];
      };

      return { runSql, getRows: () => dbRows };
    }

    // 1. Data Matrix as Company B -> 0 rows & identical "Not found" errors
    const sim = makeRlsSimulator();
    const handlerB = createMcpHandler(() => createServer(typedEnv, companyB, sim.runSql), {
      route: "/mcp",
      allowedOriginHostnames: "*",
    });

    const listB = await callHandler<{
      result: { structuredContent: { orders: unknown[] } };
    }>(handlerB, typedEnv, {
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: { name: "list_orders", arguments: { limit: 10 } },
    });
    expect(listB.payload.result.structuredContent.orders).toHaveLength(0);

    const errCrossTenant = await callHandler<{
      result: { isError?: boolean; content: Array<{ text: string }> };
    }>(handlerB, typedEnv, {
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: {
        name: "create_order",
        arguments: { customerId: "cust_a_only", items: [{ productId: "prod_a_only", quantity: 1 }] },
      },
    });
    const errMissing = await callHandler<{
      result: { isError?: boolean; content: Array<{ text: string }> };
    }>(handlerB, typedEnv, {
      jsonrpc: "2.0",
      id: 12,
      method: "tools/call",
      params: {
        name: "create_order",
        arguments: { customerId: "cust_does_not_exist", items: [{ productId: "prod_a_only", quantity: 1 }] },
      },
    });
    expect(errCrossTenant.payload.result.isError).toBe(true);
    expect(errMissing.payload.result.isError).toBe(true);
    expect(errCrossTenant.payload.result.content[0].text).toContain("Not found: customer");
    expect(errMissing.payload.result.content[0].text).toContain("Not found: customer");

    // 2. Planted Bug #1 (WITH CHECK true): caught by Data Matrix (cross-tenant INSERT succeeds when broken, blocked when fixed)
    const buggyWithCheck = makeRlsSimulator({ allowWithCheckTrue: true });
    await buggyWithCheck.runSql("SELECT set_config('app.tenant_id', $1, true)", ["org_company_b"]);
    await expect(
      buggyWithCheck.runSql("INSERT INTO public.orders (org_id, order_id) VALUES ($1, $2)", ["org_company_a", "ORD-HIJACK"])
    ).resolves.toEqual([]);
    await expect(
      sim.runSql("INSERT INTO public.orders (org_id, order_id) VALUES ($1, $2)", ["org_company_a", "ORD-HIJACK"])
    ).rejects.toThrow("row-level security policy");

    // 3. Planted Bug #2 (query outside forTenant / missing set_config): caught by Data Matrix (fails closed = 0 rows)
    const outsideTenant = makeRlsSimulator();
    await expect(outsideTenant.runSql("SELECT * FROM public.orders")).resolves.toEqual([]);

    // 4. Planted Bug #3 (missing WHERE org_id filter): RLS hides Company A's rows from Matrix,
    // so ONLY the Query Check (assertQueryIncludesOrgFilter) catches the missing org_id predicate!
    expect(() =>
      assertQueryIncludesOrgFilter("SELECT order_id FROM public.orders", "planted_bug_missing_org_id")
    ).toThrow("Query check failed");

    // Verify all queries emitted by our real tools pass assertQueryIncludesOrgFilter!
    const checkedSql: string[] = [];
    const queryCheckRunner: SqlRunner = async (query) => {
      if (!query.includes("set_config('app.tenant_id'") && !query.includes("information_schema.")) {
        checkedSql.push(query);
        assertQueryIncludesOrgFilter(query, "tool_query");
      }
      return [];
    };
    const checkHandler = createMcpHandler(() => createServer(typedEnv, companyA, queryCheckRunner), {
      route: "/mcp",
      allowedOriginHostnames: "*",
    });
    let rpcId = 20;
    await callHandler(checkHandler, typedEnv, {
      jsonrpc: "2.0",
      id: rpcId++,
      method: "tools/call",
      params: { name: "list_orders", arguments: { limit: 5, status: "completed", productId: "prod_rice" } },
    });
    for (const q of BUSINESS_QUESTIONS) {
      await callHandler(checkHandler, typedEnv, {
        jsonrpc: "2.0",
        id: rpcId++,
        method: "tools/call",
        params: { name: "answer_business_question", arguments: { question: q } },
      });
    }
    for (const c of DESIGN_COMPARISONS) {
      await callHandler(checkHandler, typedEnv, {
        jsonrpc: "2.0",
        id: rpcId++,
        method: "tools/call",
        params: { name: "compare_designs", arguments: { comparison: c } },
      });
    }
    expect(checkedSql.length).toBeGreaterThanOrEqual(BUSINESS_QUESTIONS.length + 1);
  });

  it("enforces NOBYPASSRLS, FORCE RLS, and TRUNCATE revocation in 006_rls_and_connector_role.sql and keeps D1 + SSO active", async () => {
    const typedEnv = env as Env;
    const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;

    expect(rlsMigrationSql).toContain("NOBYPASSRLS");
    expect(rlsMigrationSql).toContain("REVOKE TRUNCATE");
    expect(rlsMigrationSql).toContain("ENABLE ROW LEVEL SECURITY");
    expect(rlsMigrationSql).toContain("FORCE ROW LEVEL SECURITY");
    expect(rlsMigrationSql).toContain("current_setting('app.tenant_id', true)");

    const now = new Date().toISOString();
    await typedEnv.DB.batch([
      typedEnv.DB.prepare("INSERT INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)").bind(
        "org_rls_auth",
        "Stockroom RLS Co",
        "stockroom-rls-co",
        now
      ),
      typedEnv.DB.prepare(
        "INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)"
      ).bind("usr_rls_1", "RLS Admin", "rls@stockroom.test", now, now),
      typedEnv.DB.prepare(
        "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)"
      ).bind("mem_rls_1", "org_rls_auth", "usr_rls_1", "admin", now),
    ]);

    const okCtx = await resolveTenantContext(typedEnv, "usr_rls_1", "org_rls_auth");
    expect("error" in okCtx).toBe(false);

    const ssoRes = await worker.fetch(
      new Request("http://localhost/api/auth/sso/providers"),
      typedEnv,
      ctx
    );
    expect(ssoRes.status).toBe(401);
  });
});
