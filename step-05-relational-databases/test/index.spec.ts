import { env } from "cloudflare:test";
import { createMcpHandler } from "agents/mcp/server";
import { beforeAll, describe, expect, it, vi } from "vitest";
import authMigrationSql from "../migrations/0001_better_auth.sql?raw";
import ssoMigrationSql from "../migrations/0002_sso.sql?raw";
import m001 from "../db/migrations/001_staging_flat_sales.sql?raw";
import m002 from "../db/migrations/002_normalize_1nf.sql?raw";
import m003 from "../db/migrations/003_normalize_2nf.sql?raw";
import m004 from "../db/migrations/004_normalize_3nf.sql?raw";
import m005 from "../db/migrations/005_seed_sales_data.sql?raw";
import { resolveTenantContext, type AuthContext } from "../src/auth";
import { fetchClientMetadataResource } from "../src/cimd-fetch";
import { BUSINESS_QUESTIONS, DESIGN_COMPARISONS, type SqlRunner } from "../src/db";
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

describe("Step 05 Neon Postgres 3NF Sales MCP Server (workerd + SDK v2 + D1)", () => {
  it("returns healthy status on /health and serves OAuth discovery metadata", async () => {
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
    expect(data.name).toBe("learn-mcp-step-05");
    expect(data.auth).toContain("Enterprise SSO");
    expect(data.businessDb).toContain("Neon Postgres");

    const prmRes = await worker.fetch(
      new Request("http://localhost/.well-known/oauth-protected-resource/mcp"),
      typedEnv,
      ctx
    );
    expect(prmRes.status).toBe(200);
    const prm = (await prmRes.json()) as { scopes_supported?: string[] };
    expect(prm.scopes_supported).toContain("sales:read");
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

  it("lists read-only sales tools and executes describe_schema, answer_business_question, and compare_designs over createMcpHandler", async () => {
    const typedEnv = env as Env;
    const authCtx: AuthContext = {
      userId: "usr_sales_1",
      email: "owner@stockroom.test",
      name: "Stockroom Owner",
      orgId: "org_tenant_alpha",
      role: "admin",
    };

    const capturedQueries: Array<{ query: string; params: unknown[] }> = [];
    const testSqlRunner: SqlRunner = async (query, params = []) => {
      capturedQueries.push({ query, params });
      if (query.includes("information_schema.columns")) {
        return [
          { table_schema: "public", table_name: "categories", column_name: "org_id", data_type: "text", is_nullable: "NO" },
          { table_schema: "public", table_name: "customers", column_name: "org_id", data_type: "text", is_nullable: "NO" },
          { table_schema: "public", table_name: "products", column_name: "org_id", data_type: "text", is_nullable: "NO" },
          { table_schema: "public", table_name: "orders", column_name: "org_id", data_type: "text", is_nullable: "NO" },
          { table_schema: "public", table_name: "order_items", column_name: "unit_price", data_type: "numeric", is_nullable: "NO" },
        ];
      }
      if (query.includes("information_schema.table_constraints")) {
        return [
          {
            table_schema: "public",
            table_name: "orders",
            constraint_type: "PRIMARY KEY",
            constraint_name: "orders_pkey",
            columns: "org_id, order_id",
          },
        ];
      }
      if (query.includes("staging.flat_sales")) {
        return [{ customer_name: "Karachi Foods", cities_found: ["Karachi", "Lahore"], distinct_city_count: 2 }];
      }
      return [{ customer_name: "Karachi Foods", cities_found: ["Karachi"], distinct_city_count: 1 }];
    };

    const handler = createMcpHandler(() => createServer(typedEnv, authCtx, testSqlRunner), {
      route: "/mcp",
      allowedOriginHostnames: "*",
    });

    const listRes = await callHandler<{
      result: { tools: Array<{ name: string; annotations?: { readOnlyHint?: boolean } }> };
    }>(handler, typedEnv, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(listRes.status).toBe(200);
    const tools = listRes.payload.result.tools;
    expect(tools.map((t) => t.name).sort()).toEqual([
      "answer_business_question",
      "compare_designs",
      "describe_schema",
    ]);
    for (const t of tools) {
      expect(t.annotations?.readOnlyHint).toBe(true);
    }

    const schemaRes = await callHandler<{
      result: { isError?: boolean; structuredContent: { tables: string[] } };
    }>(handler, typedEnv, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "describe_schema", arguments: { schemaFilter: "public" } },
    });
    expect(schemaRes.payload.result.isError).toBeUndefined();
    expect(schemaRes.payload.result.structuredContent.tables).toContain("public.orders");
    expect(schemaRes.payload.result.structuredContent.tables).toContain("public.order_items");

    capturedQueries.length = 0;
    let rpcId = 10;
    for (const q of BUSINESS_QUESTIONS) {
      const qRes = await callHandler<{
        result: { isError?: boolean; structuredContent: { orgId: string; question: string } };
      }>(handler, typedEnv, {
        jsonrpc: "2.0",
        id: rpcId++,
        method: "tools/call",
        params: { name: "answer_business_question", arguments: { question: q } },
      });
      expect(qRes.payload.result.isError).toBeUndefined();
      expect(qRes.payload.result.structuredContent.orgId).toBe("org_tenant_alpha");
    }
    expect(capturedQueries).toHaveLength(BUSINESS_QUESTIONS.length);
    for (const call of capturedQueries) {
      expect(call.params).toEqual(["org_tenant_alpha"]);
      expect(call.query).toContain("org_id = $1");
    }

    capturedQueries.length = 0;
    for (const c of DESIGN_COMPARISONS) {
      const cmpRes = await callHandler<{
        result: { isError?: boolean; structuredContent: { comparison: string; orgId: string } };
      }>(handler, typedEnv, {
        jsonrpc: "2.0",
        id: rpcId++,
        method: "tools/call",
        params: { name: "compare_designs", arguments: { comparison: c } },
      });
      expect(cmpRes.payload.result.isError).toBeUndefined();
      expect(cmpRes.payload.result.structuredContent.comparison).toBe(c);
      expect(cmpRes.payload.result.structuredContent.orgId).toBe("org_tenant_alpha");
    }
    for (const call of capturedQueries) {
      expect(call.params).toEqual(["org_tenant_alpha"]);
      expect(call.query).toContain("org_id = $1");
    }
  });

  it("enforces real D1 membership and blocks SSO login on unverified domains", async () => {
    const typedEnv = env as Env;
    const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
    const now = new Date().toISOString();

    await typedEnv.DB.batch([
      typedEnv.DB.prepare(
        "INSERT INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)"
      ).bind("org_d1_sales", "Stockroom Sales Test", "stockroom-sales-test", now),
      typedEnv.DB.prepare(
        "INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)"
      ).bind("usr_sales_admin", "Sales Admin", "sales@stockroom.test", now, now),
      typedEnv.DB.prepare(
        "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)"
      ).bind("mem_sales_1", "org_d1_sales", "usr_sales_admin", "admin", now),
      typedEnv.DB.prepare(
        "INSERT INTO ssoProvider (id, issuer, oidcConfig, userId, providerId, organizationId, domain, domainVerified) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
      ).bind(
        "sso_sales_test",
        "https://idp.sales.test",
        JSON.stringify({
          issuer: "https://idp.sales.test",
          clientId: "sales-client",
          clientSecret: "sales-secret",
          authorizationEndpoint: "https://idp.sales.test/authorize",
          tokenEndpoint: "https://idp.sales.test/token",
          jwksEndpoint: "https://idp.sales.test/jwks",
          pkce: true,
        }),
        "usr_sales_admin",
        "sales-sso",
        "org_d1_sales",
        "sales.test",
        0
      ),
    ]);

    const resolved = await resolveTenantContext(typedEnv, "usr_sales_admin", "org_d1_sales");
    expect("error" in resolved).toBe(false);

    await typedEnv.DB.prepare("DELETE FROM member WHERE id = 'mem_sales_1'").run();
    const denied = await resolveTenantContext(typedEnv, "usr_sales_admin", "org_d1_sales");
    expect("error" in denied).toBe(true);

    const blockedSso = await worker.fetch(
      new Request("http://localhost/api/auth/sign-in/sso", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ domain: "sales.test", callbackURL: "/health" }),
      }),
      typedEnv,
      ctx
    );
    expect(blockedSso.status).toBe(401);
  });

  it("includes ordered 1NF-3NF SQL migrations with org_id composite keys and unit_price copy", () => {
    expect(m001).toContain("staging.flat_sales");
    expect(m002).toContain("staging.sales_1nf");
    expect(m003).toContain("staging.orders_2nf");
    expect(m004).toContain("PRIMARY KEY (org_id, category_id)");
    expect(m004).toContain("PRIMARY KEY (org_id, customer_id)");
    expect(m004).toContain("PRIMARY KEY (org_id, product_id)");
    expect(m004).toContain("PRIMARY KEY (org_id, order_id)");
    expect(m004).toContain("PRIMARY KEY (org_id, order_id, line_no)");
    expect(m004).toContain("unit_price NUMERIC(10, 2) NOT NULL CHECK (unit_price > 0)");
    expect(m005).toContain("org_demo_stockroom");
  });

  it("CIMD fetcher blocks non-HTTPS, private hosts, and HTTP redirects", async () => {
    await expect(
      fetchClientMetadataResource("http://claude.ai/client.json")
    ).rejects.toThrow("must use HTTPS");

    await expect(
      fetchClientMetadataResource("https://127.0.0.1/client.json")
    ).rejects.toThrow("not public-routable");

    const fetchSpy = vi.spyOn(globalThis, "fetch");
    try {
      fetchSpy.mockResolvedValueOnce(
        new Response(null, { status: 302, headers: { Location: "https://evil.test" } })
      );
      await expect(
        fetchClientMetadataResource("https://claude.ai/oauth/mcp-oauth-client-metadata")
      ).rejects.toThrow("refused HTTP redirect (302)");
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
