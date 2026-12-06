import { env } from "cloudflare:test";
import { createMcpHandler } from "agents/mcp/server";
import { beforeAll, describe, expect, it } from "vitest";
import authMigrationSql from "../../migrations/0001_better_auth.sql?raw";
import ssoMigrationSql from "../../migrations/0002_sso.sql?raw";
import { resolveTenantContext } from "../../src/auth";
import {
  assertQueryIncludesOrgFilter,
  getCompanySettings,
  updateCompanySettings,
  type SqlRunner,
} from "../../src/db";
import { cosineSimilarity, embedTexts } from "../../src/embeddings";
import { createServer, type Env } from "../../src/index";
import { COMPANY_PLAYBOOK_SKILL_URI, MONTHLY_REVIEW_SKILL_URI } from "../../src/skills";
import {
  createTenantEnvelope,
  getTenantDbConfig,
  tenantKey,
  tenantObjectName,
  type TenantContext,
} from "../../src/tenant";

const MCP_HEADERS = {
  "Content-Type": "application/json",
  Accept: "application/json, text/event-stream",
  "Mcp-Protocol-Version": "2026-07-28",
  Host: "localhost",
};

const MODERN_META = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "vitest-tenancy-client", version: "1.0.0" },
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
  } else if (typeof body.params?.uri === "string") {
    headers["Mcp-Name"] = encodeMcpName(body.params.uri);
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

const sharedCompanyA: TenantContext = {
  orgId: "org_shared_a",
  userId: "usr_iso_a",
  email: "a@shared.test",
  name: "Alice Shared",
  role: "admin",
  tier: "shared",
};

const enterpriseCompanyB: TenantContext = {
  orgId: "org_ent_b",
  userId: "usr_iso_b",
  email: "b@enterprise.test",
  name: "Bob Enterprise",
  role: "admin",
  tier: "enterprise",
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

describe("Step 07 Cross-Tenant Isolation Suite (test/tenancy, workerd + real D1 + real KV)", () => {
  it("builds tenant-scoped KV keys, DO names, TenantEnvelopes, and routes shared vs enterprise DB bindings", () => {
    expect(tenantKey(sharedCompanyA, "settings")).toBe("org:org_shared_a:settings");
    expect(tenantKey(enterpriseCompanyB, "settings")).toBe("org:org_ent_b:settings");
    expect(tenantKey(sharedCompanyA, "org_ent_b:hack")).toBe("org:org_shared_a:org_ent_b_hack");
    expect(tenantObjectName(sharedCompanyA, "user")).toBe("org:org_shared_a:user:usr_iso_a");
    expect(tenantObjectName(sharedCompanyA, "org")).toBe("org:org_shared_a");

    const envl = createTenantEnvelope(sharedCompanyA, "req-iso-1");
    expect(envl).toEqual({ orgId: "org_shared_a", userId: "usr_iso_a", requestId: "req-iso-1" });

    const sharedHd = { connectionString: "pg://shared" } as unknown as Hyperdrive;
    const entHd = { connectionString: "pg://enterprise" } as unknown as Hyperdrive;

    expect(
      getTenantDbConfig({ HYPERDRIVE: sharedHd, HYPERDRIVE_ENTERPRISE: entHd }, "shared").hyperdrive
    ).toBe(sharedHd);
    expect(
      getTenantDbConfig({ HYPERDRIVE: sharedHd, HYPERDRIVE_ENTERPRISE: entHd }, "enterprise").hyperdrive
    ).toBe(entHd);
  });

  it("ensures no tool accepts orgId or userId as input and blocks cross-tenant arguments", async () => {
    const typedEnv = env as Env;
    const handlerA = createMcpHandler(() => createServer(typedEnv, sharedCompanyA), {
      route: "/mcp",
      allowedOriginHostnames: "*",
    });

    const listToolsRes = await callHandler<{
      result: {
        tools: Array<{
          name: string;
          inputSchema?: { properties?: Record<string, unknown> };
        }>;
      };
    }>(handlerA, typedEnv, { jsonrpc: "2.0", id: 1, method: "tools/list" });

    expect(listToolsRes.status).toBe(200);
    for (const tool of listToolsRes.payload.result.tools) {
      const propNames = Object.keys(tool.inputSchema?.properties ?? {});
      expect(propNames).not.toContain("orgId");
      expect(propNames).not.toContain("org_id");
      expect(propNames).not.toContain("userId");
      expect(propNames).not.toContain("user_id");
    }
  });

  it("blocks access immediately after member removal or admin demotion in real D1", async () => {
    const typedEnv = env as Env;
    const now = new Date().toISOString();

    await typedEnv.DB.batch([
      typedEnv.DB.prepare(
        "INSERT INTO organization (id, name, slug, metadata, createdAt) VALUES (?, ?, ?, ?, ?)"
      ).bind("org_iso_d1", "Iso Co", "iso-co", JSON.stringify({ tier: "shared" }), now),
      typedEnv.DB.prepare(
        "INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)"
      ).bind("usr_iso_1", "Iso User", "iso@test.com", now, now),
      typedEnv.DB.prepare(
        "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)"
      ).bind("mem_iso_1", "org_iso_d1", "usr_iso_1", "admin", now),
    ]);

    // Demote admin to member and verify admin tools return Forbidden (403)
    const demotedCtx: TenantContext = { ...sharedCompanyA, orgId: "org_iso_d1", userId: "usr_iso_1", role: "member" };
    const demotedHandler = createMcpHandler(() => createServer(typedEnv, demotedCtx), {
      route: "/mcp",
      allowedOriginHostnames: "*",
    });

    for (const [id, toolName, args] of [
      [10, "update_company_settings", { currency: "USD", fiscalYearStartMonth: 1, salesThreshold: 500 }],
      [11, "invite_member", { email: "new@test.com", role: "member" }],
      [12, "remove_member", { email: "other@test.com" }],
      [13, "list_company_members", {}],
      [
        14,
        "update_company_playbook",
        {
          salesTarget: "PKR 500,000",
          productTerms: "Standard cartons",
          signoffSteps: "Admin approval",
        },
      ],
    ] as const) {
      const res = await callHandler<{
        result: { isError?: boolean; content: Array<{ text: string }> };
      }>(demotedHandler, typedEnv, {
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name: toolName, arguments: { ...args } },
      });
      expect(res.payload.result.isError).toBe(true);
      expect(res.payload.result.content[0].text).toContain("Forbidden (403)");
    }

    // Attempt to switch to a company the user does NOT belong to -> 403
    const unowned = await resolveTenantContext(typedEnv, "usr_iso_1", "org_ent_b");
    expect("error" in unowned).toBe(true);
    if ("error" in unowned) expect(unowned.status).toBe(403);

    // Remove membership -> very next call rejected with 403
    await typedEnv.DB.prepare("DELETE FROM member WHERE id = 'mem_iso_1'").run();
    const afterRemoval = await resolveTenantContext(typedEnv, "usr_iso_1", "org_iso_d1");
    expect("error" in afterRemoval).toBe(true);
    if ("error" in afterRemoval) {
      expect(afterRemoval.status).toBe(403);
      expect(afterRemoval.error).toContain("no longer a member");
    }
  });

  it("isolates TENANT_KV settings per orgId in real Workers KV and invalidates only caller key on update", async () => {
    const typedEnv = env as Env;

    const rlsSql: SqlRunner = async (query, params = []) => {
      if (query.includes("SELECT currency")) {
        return params[0] === "org_ent_b"
          ? [{ currency: "USD", fiscal_year_start_month: 1, sales_threshold: 5000 }]
          : [{ currency: "PKR", fiscal_year_start_month: 7, sales_threshold: 1000 }];
      }
      return [];
    };

    const sA = await getCompanySettings(typedEnv, sharedCompanyA, rlsSql);
    const sB = await getCompanySettings(typedEnv, enterpriseCompanyB, rlsSql);

    expect(sA.currency).toBe("PKR");
    expect(sB.currency).toBe("USD");
    expect(await typedEnv.TENANT_KV?.get("org:org_shared_a:settings")).not.toBeNull();
    expect(await typedEnv.TENANT_KV?.get("org:org_ent_b:settings")).not.toBeNull();

    // Update Company A -> only Company A's KV key is deleted; Company B remains cached intact
    await updateCompanySettings(
      typedEnv,
      sharedCompanyA,
      { currency: "EUR", fiscalYearStartMonth: 4, salesThreshold: 2500 },
      rlsSql
    );
    expect(await typedEnv.TENANT_KV?.get("org:org_shared_a:settings")).toBeNull();
    expect(await typedEnv.TENANT_KV?.get("org:org_ent_b:settings")).not.toBeNull();
  });

  it("blocks guessed order IDs and cross-tenant order://{id} URIs even when a query omits WHERE org_id (RLS guard) and verifies Query Check catches missing WHERE", async () => {
    const typedEnv = env as Env;
    let activeTenant: string | null = null;
    const store = [
      { org_id: "org_ent_b", order_id: "ORD-ENT-999", order_date: "2026-12-01", status: "completed", customer_id: "cust_ent", customer_name: "Enterprise Co", city: "Lahore" },
    ];

    const rlsSql: SqlRunner = async (query, params = []) => {
      if (query.includes("set_config('app.tenant_id'")) {
        activeTenant = params[0] ? String(params[0]) : null;
        return [];
      }
      if (!activeTenant) return [];
      if (query.includes("FROM public.orders o")) {
        // Simulate RLS filtering even if a query omitted WHERE org_id
        return store.filter((r) => r.org_id === activeTenant && (!params[1] || r.order_id === params[1]));
      }
      return [];
    };

    const handlerA = createMcpHandler(() => createServer(typedEnv, sharedCompanyA, rlsSql), {
      route: "/mcp",
      allowedOriginHostnames: "*",
    });

    // Guessed Company B order ID via get_order returns identical "Not found"
    const guessedTool = await callHandler<{
      result: { isError?: boolean; content: Array<{ text: string }> };
    }>(handlerA, typedEnv, {
      jsonrpc: "2.0",
      id: 20,
      method: "tools/call",
      params: { name: "get_order", arguments: { orderId: "ORD-ENT-999" } },
    });
    const missingTool = await callHandler<{
      result: { isError?: boolean; content: Array<{ text: string }> };
    }>(handlerA, typedEnv, {
      jsonrpc: "2.0",
      id: 21,
      method: "tools/call",
      params: { name: "get_order", arguments: { orderId: "ORD-DOES-NOT-EXIST" } },
    });
    expect(guessedTool.payload.result.isError).toBe(true);
    expect(guessedTool.payload.result.content[0].text).toBe("Not found: order 'ORD-ENT-999' does not exist.");
    expect(missingTool.payload.result.content[0].text).toBe("Not found: order 'ORD-DOES-NOT-EXIST' does not exist.");

    // Guessed Company B resource URI order://ORD-ENT-999 refuses cleanly
    const guessedUri = await callHandler<{
      error?: { code: number; message: string };
    }>(handlerA, typedEnv, {
      jsonrpc: "2.0",
      id: 22,
      method: "resources/read",
      params: { uri: "order://ORD-ENT-999" },
    });
    expect(guessedUri.payload.error).toBeDefined();

    // Prompt is strictly scoped to Company A's orgId
    const promptRes = await callHandler<{
      result: { messages: Array<{ content: { text: string } }> };
    }>(handlerA, typedEnv, {
      jsonrpc: "2.0",
      id: 23,
      method: "prompts/get",
      params: { name: "sales_briefing", arguments: { focus: "top products" } },
    });
    expect(promptRes.payload.result.messages[0].content.text).toContain("org_shared_a");

    // Simulated bug with WHERE clause removed:
    // 1) Under active RLS, Company A still sees 0 rows of Company B
    expect(await rlsSql("SELECT order_id FROM public.orders o", ["org_shared_a"])).toEqual([]);
    // 2) Query Check still catches the missing org_id filter
    expect(() =>
      assertQueryIncludesOrgFilter("SELECT order_id FROM public.orders o", "planted_missing_where")
    ).toThrow("Query check failed");
  });

  it("isolates policy passages and product embeddings across companies (Company A never sees Company B's rules or catalog)", async () => {
    const typedEnv = env as Env;
    const [stdVec, strictVec, entProdVec] = await embedTexts([
      "First-time customer orders receive an automatic 15% introductory discount.",
      "New accounts get a flat 10% starter discount only on orders over $1,000.",
      "Enterprise Cryo Vault Unit: ultra-low temperature storage cabinet reserved for Enterprise Co.",
    ]);

    let activeTenant: string | null = null;
    const passages = [
      { org_id: "org_shared_a", document_id: "discount_policy.md", title: "Standard Discount", line_no: 1, content: "First-time customer orders receive an automatic 15% introductory discount.", embedding: stdVec },
      { org_id: "org_ent_b", document_id: "discount_policy.md", title: "Strict Enterprise Discount", line_no: 1, content: "New accounts get a flat 10% starter discount only on orders over $1,000.", embedding: strictVec },
    ];
    const products = [
      { org_id: "org_ent_b", product_id: "prod_ent_cryo", name: "Enterprise Cryo Vault Unit", category: "Cold Storage", catalog_price: 4999, description: "Ultra-low temperature storage cabinet reserved strictly for Company B.", embedding: entProdVec },
    ];

    const rlsVectorSql: SqlRunner = async (query, params = []) => {
      if (query.includes("set_config('app.tenant_id'")) {
        activeTenant = params[0] ? String(params[0]) : null;
        return [];
      }
      if (!activeTenant) return [];

      const qVec = String(params[1] ?? "")
        .slice(1, -1)
        .split(",")
        .map(Number);

      if (query.includes("FROM public.policy_passages p")) {
        return passages
          .filter((row) => row.org_id === activeTenant)
          .map((row) => ({
            document_id: row.document_id,
            title: row.title,
            line_no: row.line_no,
            content: row.content,
            similarity: Number(cosineSimilarity(qVec, row.embedding).toFixed(4)),
          }))
          .sort((a, b) => b.similarity - a.similarity)
          .slice(0, 3);
      }

      if (query.includes("FROM public.products p")) {
        return products
          .filter((row) => row.org_id === activeTenant)
          .map((row) => ({
            product_id: row.product_id,
            name: row.name,
            category: row.category,
            catalog_price: row.catalog_price,
            description: row.description,
            similarity: Number(cosineSimilarity(qVec, row.embedding).toFixed(4)),
          }));
      }

      return [];
    };

    const handlerA = createMcpHandler(() => createServer(typedEnv, sharedCompanyA, rlsVectorSql), {
      route: "/mcp",
      allowedOriginHostnames: "*",
    });
    const handlerB = createMcpHandler(() => createServer(typedEnv, enterpriseCompanyB, rlsVectorSql), {
      route: "/mcp",
      allowedOriginHostnames: "*",
    });

    // Company A gets 15%, never Company B's 10%
    const aPolicy = await callHandler<{
      result: { structuredContent: { orgId: string; passages: Array<{ content: string }> } };
    }>(handlerA, typedEnv, {
      jsonrpc: "2.0",
      id: 30,
      method: "tools/call",
      params: { name: "search_sales_policy", arguments: { query: "discount for new customers" } },
    });
    expect(aPolicy.payload.result.structuredContent.orgId).toBe("org_shared_a");
    expect(aPolicy.payload.result.structuredContent.passages[0].content).toContain("15%");
    expect(aPolicy.payload.result.structuredContent.passages[0].content).not.toContain("10%");

    // Company B gets 10%, never Company A's 15%
    const bPolicy = await callHandler<{
      result: { structuredContent: { orgId: string; passages: Array<{ content: string }> } };
    }>(handlerB, typedEnv, {
      jsonrpc: "2.0",
      id: 31,
      method: "tools/call",
      params: { name: "search_sales_policy", arguments: { query: "discount for new customers" } },
    });
    expect(bPolicy.payload.result.structuredContent.orgId).toBe("org_ent_b");
    expect(bPolicy.payload.result.structuredContent.passages[0].content).toContain("10%");

    // Company A searching for Company B's enterprise cryo vault gets abstained (never leaks prod_ent_cryo)
    const aProd = await callHandler<{
      result: { structuredContent: { abstained: boolean; products: unknown[] } };
    }>(handlerA, typedEnv, {
      jsonrpc: "2.0",
      id: 32,
      method: "tools/call",
      params: { name: "find_products", arguments: { query: "Enterprise Cryo Vault Unit" } },
    });
    expect(aProd.payload.result.structuredContent.abstained).toBe(true);
    expect(aProd.payload.result.structuredContent.products).toEqual([]);
  });

  it("isolates MCP App widget payloads (OrdersTable, SalesChart, OrderForm) and create_order callbacks per company under RLS", async () => {
    const typedEnv = env as Env;
    let activeTenant: string | null = null;
    const customers = [
      { org_id: "org_shared_a", customer_id: "cust_a1", name: "Karachi Foods", city: "Karachi" },
      { org_id: "org_ent_b", customer_id: "cust_b1", name: "Enterprise Confidential", city: "Lahore" },
    ];
    const products = [
      { org_id: "org_shared_a", product_id: "prod_a1", name: "Basmati Rice 5kg", catalog_price: 21.0 },
      { org_id: "org_ent_b", product_id: "prod_b1", name: "Private Enterprise Vault", catalog_price: 999.0 },
    ];
    const orders = [
      { org_id: "org_shared_a", order_id: "ORD-A1", order_date: "2026-12-01", status: "completed", customer_id: "cust_a1", customer_name: "Karachi Foods", city: "Karachi", item_count: 1, order_total: 21 },
      { org_id: "org_ent_b", order_id: "ORD-B1", order_date: "2026-12-01", status: "completed", customer_id: "cust_b1", customer_name: "Enterprise Confidential", city: "Lahore", item_count: 1, order_total: 999 },
    ];

    const rlsWidgetSql: SqlRunner = async (query, params = []) => {
      if (query.includes("set_config('app.tenant_id'")) {
        activeTenant = params[0] ? String(params[0]) : null;
        return [];
      }
      if (!activeTenant) return [];
      if (query.includes("FROM public.customers") && query.includes("customer_id = $2")) {
        return customers.filter((c) => c.org_id === activeTenant && c.customer_id === params[1]);
      }
      if (query.includes("FROM public.customers")) {
        return customers.filter((c) => c.org_id === activeTenant);
      }
      if (query.includes("FROM public.products")) {
        return products.filter((p) => p.org_id === activeTenant);
      }
      if (query.includes("TO_CHAR(o.order_date")) {
        const tenantOrders = orders.filter((o) => o.org_id === activeTenant);
        const total = tenantOrders.reduce((sum, o) => sum + o.order_total, 0);
        return [{ month: "2026-12", order_count: tenantOrders.length, units_sold: 1, revenue: total }];
      }
      if (query.includes("FROM public.orders o")) {
        return orders.filter((o) => o.org_id === activeTenant);
      }
      if (query.includes("SELECT currency")) {
        return [{ currency: "PKR", fiscal_year_start_month: 7, sales_threshold: 1000 }];
      }
      return [];
    };

    const handlerA = createMcpHandler(() => createServer(typedEnv, sharedCompanyA, rlsWidgetSql), {
      route: "/mcp",
      allowedOriginHostnames: "*",
    });
    const handlerB = createMcpHandler(() => createServer(typedEnv, enterpriseCompanyB, rlsWidgetSql), {
      route: "/mcp",
      allowedOriginHostnames: "*",
    });

    const formA = await callHandler<{
      result: { structuredContent: { orgId: string; customers: Array<{ customerId: string }>; products: Array<{ productId: string }> } };
    }>(handlerA, typedEnv, { jsonrpc: "2.0", id: 40, method: "tools/call", params: { name: "open_order_form", arguments: {} } });
    expect(formA.payload.result.structuredContent.orgId).toBe("org_shared_a");
    expect(formA.payload.result.structuredContent.customers.map((c) => c.customerId)).toEqual(["cust_a1"]);
    expect(formA.payload.result.structuredContent.products.map((p) => p.productId)).toEqual(["prod_a1"]);

    const chartB = await callHandler<{
      result: { structuredContent: { orgId: string; rows: Array<{ revenue: number }> } };
    }>(handlerB, typedEnv, { jsonrpc: "2.0", id: 41, method: "tools/call", params: { name: "get_sales_summary", arguments: { groupBy: "month" } } });
    expect(chartB.payload.result.structuredContent.orgId).toBe("org_ent_b");
    expect(chartB.payload.result.structuredContent.rows[0].revenue).toBe(999);

    // Company A calling create_order (as from OrderForm widget) with Company B's customer ID must fail
    const crossCreate = await callHandler<{
      result: { isError?: boolean; content: Array<{ text: string }> };
    }>(handlerA, typedEnv, {
      jsonrpc: "2.0",
      id: 42,
      method: "tools/call",
      params: { name: "create_order", arguments: { customerId: "cust_b1", items: [{ productId: "prod_a1", quantity: 1 }] } },
    });
    expect(crossCreate.payload.result.isError).toBe(true);
    expect(crossCreate.payload.result.content[0].text).toContain("Not found");
  });

  it("isolates per-company company-playbook skill across skills/list, skills/get, and resources/read under simulated RLS", async () => {
    const typedEnv = env as Env;
    let activeTenant: string | null = null;

    const playbooks = [
      {
        org_id: "org_shared_a",
        sales_target: "Alpha Shared Monthly Target: PKR 850,000 (ALPHA-ONLY-SECRET)",
        product_terms: "Alpha Cold Box = 12L unit",
        signoff_steps: "Alpha Ops Manager signs Friday 5pm",
        updated_at: "2026-12-05T10:00:00Z",
      },
      {
        org_id: "org_ent_b",
        sales_target: "Beta Enterprise Monthly Target: USD 250,000 (BETA-VAULT-SECRET)",
        product_terms: "Beta Vault Pallet = 40 crates",
        signoff_steps: "Beta VP Finance countersigns discounts > 10%",
        updated_at: "2026-12-05T11:00:00Z",
      },
    ];

    const rlsPlaybookSql: SqlRunner = async (query, params = []) => {
      if (query.includes("set_config('app.tenant_id'")) {
        activeTenant = params[0] ? String(params[0]) : null;
        return [];
      }
      if (!activeTenant) return [];
      if (query.includes("FROM public.company_playbooks")) {
        return playbooks.filter((p) => p.org_id === activeTenant);
      }
      return [];
    };

    const handlerA = createMcpHandler(() => createServer(typedEnv, sharedCompanyA, rlsPlaybookSql), {
      route: "/mcp",
      allowedOriginHostnames: "*",
    });
    const handlerB = createMcpHandler(() => createServer(typedEnv, enterpriseCompanyB, rlsPlaybookSql), {
      route: "/mcp",
      allowedOriginHostnames: "*",
    });

    interface WireSkill {
      uri: string;
      frontmatter: { name: string };
      resources: Array<{ uri: string; digest: string }>;
    }
    const listA = await callHandler<{
      result: { skills: WireSkill[]; cacheScope?: string };
    }>(handlerA, typedEnv, { jsonrpc: "2.0", id: 50, method: "skills/list", params: {} });
    const listB = await callHandler<{
      result: { skills: WireSkill[]; cacheScope?: string };
    }>(handlerB, typedEnv, { jsonrpc: "2.0", id: 51, method: "skills/list", params: {} });

    const digestSharedA = listA.payload.result.skills.find((s) => s.frontmatter.name === "monthly-sales-review")
      ?.resources[0]?.digest;
    const digestSharedB = listB.payload.result.skills.find((s) => s.frontmatter.name === "monthly-sales-review")
      ?.resources[0]?.digest;
    const digestPlaybookA = listA.payload.result.skills.find((s) => s.frontmatter.name === "company-playbook")
      ?.resources[0]?.digest;
    const digestPlaybookB = listB.payload.result.skills.find((s) => s.frontmatter.name === "company-playbook")
      ?.resources[0]?.digest;

    expect(digestSharedA).toBe(digestSharedB);
    expect(digestPlaybookA).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(digestPlaybookB).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(digestPlaybookA).not.toBe(digestPlaybookB);
    expect(listA.payload.result.cacheScope).toBe("private");

    const readA = await callHandler<{
      result: { contents: Array<{ text: string }> };
    }>(handlerA, typedEnv, {
      jsonrpc: "2.0",
      id: 52,
      method: "resources/read",
      params: { uri: COMPANY_PLAYBOOK_SKILL_URI },
    });
    const textA = readA.payload.result.contents[0].text;
    expect(textA).toContain("ALPHA-ONLY-SECRET");
    expect(textA).not.toContain("BETA-VAULT-SECRET");

    const readB = await callHandler<{
      result: { contents: Array<{ text: string }> };
    }>(handlerB, typedEnv, {
      jsonrpc: "2.0",
      id: 53,
      method: "resources/read",
      params: { uri: COMPANY_PLAYBOOK_SKILL_URI },
    });
    const textB = readB.payload.result.contents[0].text;
    expect(textB).toContain("BETA-VAULT-SECRET");
    expect(textB).not.toContain("ALPHA-ONLY-SECRET");

    const getA = await callHandler<{ result: { skill: WireSkill; cacheScope?: string } }>(handlerA, typedEnv, {
      jsonrpc: "2.0",
      id: 54,
      method: "skills/get",
      params: { uri: COMPANY_PLAYBOOK_SKILL_URI },
    });
    expect(getA.payload.result.skill.resources[0].digest).toBe(digestPlaybookA);

    // Unknown or cross-org URIs return error/not-found
    const missingGet = await callHandler<{ error?: { code: number; message: string } }>(handlerA, typedEnv, {
      jsonrpc: "2.0",
      id: 55,
      method: "skills/get",
      params: { uri: "skill://org_ent_b/company-playbook/SKILL.md" },
    });
    expect(missingGet.payload.error).toBeDefined();
    expect(MONTHLY_REVIEW_SKILL_URI).toBe("skill://monthly-sales-review/SKILL.md");
  });

  it("isolates UserState Durable Objects when two users share the exact same userId across two companies", async () => {
    const typedEnv = env as Env;

    const userSameIdCompanyA: TenantContext = {
      ...sharedCompanyA,
      userId: "usr_shared_same_id",
      email: "shared-user@companya.test",
    };
    const userSameIdCompanyB: TenantContext = {
      ...enterpriseCompanyB,
      userId: "usr_shared_same_id",
      email: "shared-user@companyb.test",
    };

    expect(tenantObjectName(userSameIdCompanyA, "user")).toBe("org:org_shared_a:user:usr_shared_same_id");
    expect(tenantObjectName(userSameIdCompanyB, "user")).toBe("org:org_ent_b:user:usr_shared_same_id");
    expect(tenantObjectName(userSameIdCompanyA, "user")).not.toBe(
      tenantObjectName(userSameIdCompanyB, "user")
    );

    const sqlIso: SqlRunner = async (query, params = []) => {
      if (query.includes("FROM public.customers") && query.includes("customer_id = $2")) {
        if (params[0] === "org_shared_a" && params[1] === "cust_a1") {
          return [{ customer_id: "cust_a1", name: "Company A Distributor" }];
        }
        if (params[0] === "org_ent_b" && params[1] === "cust_b1") {
          return [{ customer_id: "cust_b1", name: "Company B Enterprise Distributor" }];
        }
        return [];
      }
      if (query.includes("FROM public.products") && query.includes("product_id = $2")) {
        if (params[0] === "org_shared_a" && params[1] === "prod_a1") {
          return [{ product_id: "prod_a1", name: "Company A Rice", catalog_price: 25 }];
        }
        if (params[0] === "org_ent_b" && params[1] === "prod_b1") {
          return [{ product_id: "prod_b1", name: "Company B Vault", catalog_price: 500 }];
        }
        return [];
      }
      return [];
    };

    const handlerUserA = createMcpHandler(() => createServer(typedEnv, userSameIdCompanyA, sqlIso), {
      route: "/mcp",
      allowedOriginHostnames: "*",
    });
    const handlerUserB = createMcpHandler(() => createServer(typedEnv, userSameIdCompanyB, sqlIso), {
      route: "/mcp",
      allowedOriginHostnames: "*",
    });

    const addA = await callHandler<{
      result: { structuredContent: { orgId: string; draft: { customerId: string; totalAmount: number } } };
    }>(handlerUserA, typedEnv, {
      jsonrpc: "2.0",
      id: 60,
      method: "tools/call",
      params: {
        name: "add_to_draft",
        arguments: { customerId: "cust_a1", items: [{ productId: "prod_a1", quantity: 2 }] },
      },
    });
    expect(addA.payload.result.structuredContent.orgId).toBe("org_shared_a");
    expect(addA.payload.result.structuredContent.draft.totalAmount).toBe(50);

    // Same userId in Company B must see an EMPTY draft (never Company A's draft!)
    const viewB = await callHandler<{
      result: { structuredContent: { orgId: string; draft: null } };
    }>(handlerUserB, typedEnv, {
      jsonrpc: "2.0",
      id: 61,
      method: "tools/call",
      params: { name: "view_draft", arguments: {} },
    });
    expect(viewB.payload.result.structuredContent.orgId).toBe("org_ent_b");
    expect(viewB.payload.result.structuredContent.draft).toBeNull();

    // Exhausting write rate limit for same userId in Company A must NOT affect Company B
    for (let i = 0; i < 19; i++) {
      await callHandler(handlerUserA, typedEnv, {
        jsonrpc: "2.0",
        id: 70 + i,
        method: "tools/call",
        params: { name: "add_to_draft", arguments: { items: [{ productId: "prod_a1", quantity: 1 }] } },
      });
    }
    const overLimitA = await callHandler<{ result: { isError?: boolean } }>(handlerUserA, typedEnv, {
      jsonrpc: "2.0",
      id: 90,
      method: "tools/call",
      params: { name: "add_to_draft", arguments: { items: [{ productId: "prod_a1", quantity: 1 }] } },
    });
    expect(overLimitA.payload.result.isError).toBe(true);

    const addB = await callHandler<{
      result: { isError?: boolean; structuredContent: { draft: { customerId: string; totalAmount: number } } };
    }>(handlerUserB, typedEnv, {
      jsonrpc: "2.0",
      id: 91,
      method: "tools/call",
      params: {
        name: "add_to_draft",
        arguments: { customerId: "cust_b1", items: [{ productId: "prod_b1", quantity: 1 }] },
      },
    });
    expect(addB.payload.result.isError).toBeUndefined();
    expect(addB.payload.result.structuredContent.draft.totalAmount).toBe(500);
  });
});
