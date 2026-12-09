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
import {
  ORDER_IMPORTS_QUEUE_NAME,
  type OrderImportBatchMessage,
  handleOrderImportBatch,
} from "../../src/imports";
import {
  EVENTS_QUEUE_NAME,
  type EventOutboxQueueMessage,
  handleEventOutboxBatch,
  processEventOutboxMessage,
} from "../../src/events";
import { COMPANY_PLAYBOOK_SKILL_URI, MONTHLY_REVIEW_SKILL_URI } from "../../src/skills";
import {
  REPORT_APPROVAL_EVENT_TYPE,
  type ReportApprovalEventPayload,
  type SalesReportWorkflowParams,
  type TaskInputUpdateEventPayload,
  type WorkflowStepRunner,
  executeSalesReportWorkflow,
} from "../../src/workflows";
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
  } else if (typeof body.params?.taskId === "string") {
    headers["Mcp-Name"] = encodeMcpName(body.params.taskId);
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

  it("re-checks user membership in D1 mid-import, refuses remaining queued batches on removal, and isolates imports across companies", async () => {
    const typedEnv = env as Env;
    const now = new Date().toISOString();

    await typedEnv.DB.batch([
      typedEnv.DB.prepare(
        "INSERT OR IGNORE INTO organization (id, name, slug, metadata, createdAt) VALUES (?, ?, ?, ?, ?)"
      ).bind("org_iso_q_a", "Iso Queue Co A", "iso-q-a", JSON.stringify({ tier: "shared" }), now),
      typedEnv.DB.prepare(
        "INSERT OR IGNORE INTO organization (id, name, slug, metadata, createdAt) VALUES (?, ?, ?, ?, ?)"
      ).bind("org_iso_q_b", "Iso Queue Co B", "iso-q-b", JSON.stringify({ tier: "shared" }), now),
      typedEnv.DB.prepare(
        "INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)"
      ).bind("usr_q_mid", "Mid-Removal User", "mid@iso.test", now, now),
      typedEnv.DB.prepare(
        "INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)"
      ).bind("usr_q_b", "Company B User", "b@iso.test", now, now),
      typedEnv.DB.prepare(
        "INSERT OR IGNORE INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)"
      ).bind("mem_q_mid", "org_iso_q_a", "usr_q_mid", "member", now),
      typedEnv.DB.prepare(
        "INSERT OR IGNORE INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)"
      ).bind("mem_q_b", "org_iso_q_b", "usr_q_b", "admin", now),
    ]);

    const userACtx: TenantContext = {
      orgId: "org_iso_q_a",
      userId: "usr_q_mid",
      email: "mid@iso.test",
      name: "Mid-Removal User",
      role: "member",
      tier: "shared",
    };
    const userBCtx: TenantContext = {
      orgId: "org_iso_q_b",
      userId: "usr_q_b",
      email: "b@iso.test",
      name: "Company B User",
      role: "admin",
      tier: "shared",
    };

    let activeTenant: string | null = null;
    const imports = new Map<string, { org_id: string; import_id: string; started_by_user_id: string; status: string; total_rows: number; done_rows: number; failed_rows: number; refusal_reason: string | null; created_at: string; updated_at: string }>();
    const rowResults = new Map<string, { org_id: string; import_id: string; row_no: number; status: string; order_id: string | null; error_reason: string | null }>();
    const insertedOrders: Array<{ org_id: string; order_id: string }> = [];

    const isoQueueSql: SqlRunner = async (query, params = []) => {
      if (query.includes("set_config('app.tenant_id'")) {
        activeTenant = params[0] ? String(params[0]) : null;
        return [];
      }
      if (!activeTenant) return [];
      if (query.includes("INSERT INTO public.imports")) {
        imports.set(`${activeTenant}:${params[1]}`, {
          org_id: activeTenant,
          import_id: String(params[1]),
          started_by_user_id: String(params[2]),
          status: "queued",
          total_rows: Number(params[3]),
          done_rows: 0,
          failed_rows: 0,
          refusal_reason: null,
          created_at: now,
          updated_at: now,
        });
        return [];
      }
      if (query.includes("FROM public.imports") && query.includes("started_by_user_id = $3")) {
        const imp = imports.get(`${activeTenant}:${params[1]}`);
        return imp && imp.started_by_user_id === String(params[2]) ? [imp] : [];
      }
      if (query.includes("FROM public.imports")) {
        const imp = imports.get(`${activeTenant}:${params[1]}`);
        return imp ? [imp] : [];
      }
      if (query.includes("FROM public.import_row_results") && query.includes("row_no = $3")) {
        const rr = rowResults.get(`${activeTenant}:${params[1]}:${params[2]}`);
        return rr ? [{ status: rr.status }] : [];
      }
      if (query.includes("COUNT(*) FILTER")) {
        let done = 0;
        let failed = 0;
        let refused = 0;
        for (const rr of rowResults.values()) {
          if (rr.org_id === activeTenant && rr.import_id === String(params[1])) {
            if (rr.status === "inserted") done++;
            else if (rr.status === "failed") failed++;
            else if (rr.status === "refused") {
              failed++;
              refused++;
            }
          }
        }
        return [{ done_rows: done, failed_rows: failed, refused_rows: refused }];
      }
      if (query.includes("UPDATE public.imports")) {
        const imp = imports.get(`${activeTenant}:${params[1]}`);
        if (imp) {
          imp.done_rows = Number(params[2]);
          imp.failed_rows = Number(params[3]);
          imp.status = String(params[4]);
          imp.refusal_reason = params[5] ? String(params[5]) : imp.refusal_reason;
        }
        return [];
      }
      if (query.includes("INSERT INTO public.import_row_results")) {
        const key = `${activeTenant}:${params[1]}:${params[2]}`;
        if (!rowResults.has(key)) {
          rowResults.set(key, {
            org_id: activeTenant,
            import_id: String(params[1]),
            row_no: Number(params[2]),
            status: query.includes("'refused'") ? "refused" : query.includes("'failed'") ? "failed" : "inserted",
            order_id: query.includes("'inserted'") ? String(params[3]) : null,
            error_reason: query.includes("'inserted'") ? null : String(params[3]),
          });
        }
        return [];
      }
      if (query.includes("FROM public.import_row_results") && query.includes("status IN ('failed', 'refused')")) {
        return Array.from(rowResults.values()).filter(
          (r) => r.org_id === activeTenant && r.import_id === String(params[1]) && (r.status === "failed" || r.status === "refused")
        );
      }
      if (query.includes("FROM public.customers")) {
        return activeTenant === "org_iso_q_a" && params[1] === "cust_a1" ? [{ customer_id: "cust_a1" }] : [];
      }
      if (query.includes("FROM public.products")) {
        return activeTenant === "org_iso_q_a" && params[1] === "prod_a1"
          ? [{ product_id: "prod_a1", catalog_price: 25 }]
          : [];
      }
      if (query.includes("INSERT INTO public.orders")) {
        insertedOrders.push({ org_id: activeTenant, order_id: String(params[1]) });
        return [];
      }
      return [];
    };

    const sent: OrderImportBatchMessage[] = [];
    const envWithQueue: Env = {
      ...typedEnv,
      ORDER_IMPORTS_QUEUE: {
        send: async (b: OrderImportBatchMessage) => {
          sent.push(b);
        },
        sendBatch: async (items: Array<{ body: OrderImportBatchMessage }>) => {
          sent.push(...items.map((x) => x.body));
        },
      } as unknown as Queue<OrderImportBatchMessage>,
    };

    const handlerA = createMcpHandler(() => createServer(envWithQueue, userACtx, isoQueueSql), {
      route: "/mcp",
      allowedOriginHostnames: "*",
    });
    const handlerB = createMcpHandler(() => createServer(envWithQueue, userBCtx, isoQueueSql), {
      route: "/mcp",
      allowedOriginHostnames: "*",
    });

    // Queue 52 rows -> 2 batches (50 + 2)
    const csv52 = [
      "customer_id,order_date,product_id,quantity",
      ...Array.from({ length: 52 }, () => "cust_a1,2026-11-20,prod_a1,1"),
    ].join("\n");
    const queued = await callHandler<{ result: { structuredContent: { importId: string } } }>(
      handlerA,
      envWithQueue,
      { jsonrpc: "2.0", id: 95, method: "tools/call", params: { name: "bulk_import_orders", arguments: { csv: csv52 } } }
    );
    const importId = queued.payload.result.structuredContent.importId;
    expect(sent).toHaveLength(2);

    const deliver = async (body: OrderImportBatchMessage) => {
      let acked = false;
      await handleOrderImportBatch(
        {
          queue: ORDER_IMPORTS_QUEUE_NAME,
          messages: [{ id: "m", timestamp: new Date(), body, attempts: 1, ack: () => { acked = true; }, retry: () => {} }],
          ackAll: () => {},
          retryAll: () => {},
        } as unknown as MessageBatch<OrderImportBatchMessage>,
        envWithQueue,
        isoQueueSql
      );
      return acked;
    };

    // Batch 1 executes while user is still a member -> 50 orders inserted
    expect(await deliver(sent[0])).toBe(true);
    expect(insertedOrders).toHaveLength(50);

    // Company B cannot view Company A's importId
    const bLookup = await callHandler<{ result: { isError?: boolean; content: Array<{ text: string }> } }>(
      handlerB,
      envWithQueue,
      { jsonrpc: "2.0", id: 96, method: "tools/call", params: { name: "get_import_status", arguments: { importId } } }
    );
    expect(bLookup.payload.result.isError).toBe(true);
    expect(bLookup.payload.result.content[0].text).toContain("Not found");

    // Cross-company forged envelope (Company B user trying to target Company A's importId) -> refuses & writes nothing
    await deliver({ ...sent[1], envelope: createTenantEnvelope(userBCtx, "forged") });
    expect(insertedOrders).toHaveLength(50);

    // Remove user from D1 mid-import -> Batch 2 MUST be refused at runtime!
    await typedEnv.DB.prepare("DELETE FROM member WHERE id = 'mem_q_mid'").run();
    expect(await deliver(sent[1])).toBe(true);
    expect(insertedOrders).toHaveLength(50); // Zero rows inserted from Batch 2!

    const imp = imports.get(`org_iso_q_a:${importId}`);
    expect(imp?.status).toBe("refused");
    expect(imp?.refusal_reason).toContain("no longer a member");

    // Demote a second active importer mid-import ('member' -> 'readonly') -> remaining batch MUST be refused at runtime!
    await typedEnv.DB.batch([
      typedEnv.DB.prepare(
        "INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)"
      ).bind("usr_q_demote", "Demoted Importer", "demote@iso.test", now, now),
      typedEnv.DB.prepare(
        "INSERT OR IGNORE INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)"
      ).bind("mem_q_demote", "org_iso_q_a", "usr_q_demote", "member", now),
    ]);

    const demoteUserCtx: TenantContext = {
      orgId: "org_iso_q_a",
      userId: "usr_q_demote",
      email: "demote@iso.test",
      name: "Demoted Importer",
      role: "member",
      tier: "shared",
    };

    sent.length = 0;
    const handlerDemote = createMcpHandler(() => createServer(envWithQueue, demoteUserCtx, isoQueueSql), {
      route: "/mcp",
      allowedOriginHostnames: "*",
    });
    const queued2 = await callHandler<{ result: { structuredContent: { importId: string } } }>(
      handlerDemote,
      envWithQueue,
      { jsonrpc: "2.0", id: 97, method: "tools/call", params: { name: "bulk_import_orders", arguments: { csv: csv52 } } }
    );
    const importId2 = queued2.payload.result.structuredContent.importId;
    expect(sent).toHaveLength(2);

    // Batch 1 runs while member -> +50 orders (total 100)
    expect(await deliver(sent[0])).toBe(true);
    expect(insertedOrders).toHaveLength(100);

    // Demote member role to 'readonly' in D1 mid-import -> Batch 2 MUST be refused at runtime!
    await typedEnv.DB.prepare("UPDATE member SET role = 'readonly' WHERE id = 'mem_q_demote'").run();
    expect(await deliver(sent[1])).toBe(true);
    expect(insertedOrders).toHaveLength(100);

    const imp2 = imports.get(`org_iso_q_a:${importId2}`);
    expect(imp2?.status).toBe("refused");
    expect(imp2?.refusal_reason).toContain("readonly");
    expect(imp2?.refusal_reason).toContain("not permitted to import orders");

    // Calling bulk_import_orders directly with a non-import role must fail with 403
    const readonlyHandler = createMcpHandler(
      () => createServer(envWithQueue, { ...demoteUserCtx, role: "readonly" }, isoQueueSql),
      { route: "/mcp", allowedOriginHostnames: "*" }
    );
    const blockedCall = await callHandler<{ result: { isError?: boolean; content: Array<{ text: string }> } }>(
      readonlyHandler,
      envWithQueue,
      { jsonrpc: "2.0", id: 98, method: "tools/call", params: { name: "bulk_import_orders", arguments: { csv: csv52 } } }
    );
    expect(blockedCall.payload.result.isError).toBe(true);
    expect(blockedCall.payload.result.content[0].text).toContain("Forbidden (403)");
  });

  it("enforces tenant isolation on Workflows and re-checks D1 approver & starter roles right before publishing", async () => {
    const typedEnv = env as Env;
    const now = new Date().toISOString();

    await typedEnv.DB.batch([
      typedEnv.DB.prepare(
        "INSERT OR IGNORE INTO organization (id, name, slug, metadata, createdAt) VALUES (?, ?, ?, ?, ?)"
      ).bind("org_iso_wf_a", "Iso Workflow Co A", "iso-wf-a", JSON.stringify({ tier: "shared" }), now),
      typedEnv.DB.prepare(
        "INSERT OR IGNORE INTO organization (id, name, slug, metadata, createdAt) VALUES (?, ?, ?, ?, ?)"
      ).bind("org_iso_wf_b", "Iso Workflow Co B", "iso-wf-b", JSON.stringify({ tier: "shared" }), now),
      typedEnv.DB.prepare(
        "INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)"
      ).bind("usr_wf_starter", "Starter Member", "starter@wf-iso.test", now, now),
      typedEnv.DB.prepare(
        "INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)"
      ).bind("usr_wf_approver", "Approver Admin", "approver@wf-iso.test", now, now),
      typedEnv.DB.prepare(
        "INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)"
      ).bind("usr_wf_b", "Other Co Admin", "b@wf-iso.test", now, now),
      typedEnv.DB.prepare(
        "INSERT OR IGNORE INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)"
      ).bind("mem_wf_starter", "org_iso_wf_a", "usr_wf_starter", "member", now),
      typedEnv.DB.prepare(
        "INSERT OR IGNORE INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)"
      ).bind("mem_wf_approver", "org_iso_wf_a", "usr_wf_approver", "admin", now),
      typedEnv.DB.prepare(
        "INSERT OR IGNORE INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)"
      ).bind("mem_wf_b", "org_iso_wf_b", "usr_wf_b", "admin", now),
    ]);

    const starterCtx: TenantContext = {
      orgId: "org_iso_wf_a",
      userId: "usr_wf_starter",
      email: "starter@wf-iso.test",
      name: "Starter Member",
      role: "member",
      tier: "shared",
    };
    const approverCtx: TenantContext = {
      orgId: "org_iso_wf_a",
      userId: "usr_wf_approver",
      email: "approver@wf-iso.test",
      name: "Approver Admin",
      role: "admin",
      tier: "shared",
    };
    const otherCoCtx: TenantContext = {
      orgId: "org_iso_wf_b",
      userId: "usr_wf_b",
      email: "b@wf-iso.test",
      name: "Other Co Admin",
      role: "admin",
      tier: "shared",
    };

    let activeTenant: string | null = null;
    const reports = new Map<
      string,
      {
        org_id: string;
        run_id: string;
        started_by_user_id: string;
        report_year: number;
        start_date: string | null;
        end_date: string | null;
        span_months: number;
        status: string;
        current_step: string;
        progress_pct: number;
        stage_label: string;
        row_count: number;
        summary_json: unknown;
        input_requests_json: unknown;
        request_state_nonce: string | null;
        approved_by_user_id: string | null;
        refusal_reason: string | null;
        cancelled_reason: string | null;
        error_reason: string | null;
        created_at: string;
        updated_at: string;
        published_at: string | null;
      }
    >();

    const isoWfSql: SqlRunner = async (query, params = []) => {
      if (query.includes("set_config('app.tenant_id'")) {
        activeTenant = params[0] ? String(params[0]) : null;
        return [];
      }
      if (!activeTenant) return [];
      if (query.includes("SELECT COUNT(*)::int AS line_count")) {
        return [{ line_count: activeTenant === "org_iso_wf_a" ? 1 : 0 }];
      }
      if (query.includes("INSERT INTO public.reports")) {
        const key = `${activeTenant}:${params[1]}`;
        const ts = new Date().toISOString();
        const existing = reports.get(key);
        if (!existing) {
          reports.set(key, {
            org_id: activeTenant,
            run_id: String(params[1]),
            started_by_user_id: String(params[2]),
            report_year: Number(params[3]),
            start_date: String(params[4]),
            end_date: String(params[5]),
            span_months: Number(params[6] ?? 12),
            status: query.includes("'computing'") ? "computing" : "queued",
            current_step: query.includes("'computing'") ? "fetching_sales" : "queued",
            progress_pct: query.includes("'computing'") ? 15 : 5,
            stage_label: query.includes("'computing'") ? "Verified company permissions" : "Queued report job",
            row_count: 0,
            summary_json: null,
            input_requests_json: null,
            request_state_nonce: null,
            approved_by_user_id: null,
            refusal_reason: null,
            cancelled_reason: null,
            error_reason: null,
            created_at: ts,
            updated_at: ts,
            published_at: null,
          });
        } else if (existing.status === "queued" || existing.status === "computing") {
          existing.status = "computing";
          existing.current_step = "fetching_sales";
          existing.progress_pct = 15;
          existing.stage_label = "Verified company permissions";
          existing.updated_at = ts;
        }
        return [];
      }
      if (query.includes("FROM public.orders o")) {
        return activeTenant === "org_iso_wf_a"
          ? [
              {
                order_id: "ORD-A1",
                order_date: "2026-06-01",
                customer_id: "cust_a1",
                customer_name: "Alpha Co",
                product_id: "prod_a1",
                product_name: "Alpha Rice",
                quantity: 3,
                line_revenue: 63,
              },
            ]
          : [];
      }
      if (query.includes("UPDATE public.reports")) {
        const rec = reports.get(`${activeTenant}:${params[1]}`);
        if (!rec) return [];
        const ts = new Date().toISOString();
        if (query.includes("status = 'input_required'")) {
          rec.status = "input_required";
          rec.current_step = "awaiting_large_report_confirmation";
          rec.progress_pct = 20;
          rec.stage_label = "Confirmation required for multi-year report";
          rec.input_requests_json = JSON.parse(String(params[2]));
          rec.request_state_nonce = String(params[3]);
        } else if (query.includes("current_step = 'fetching_sales'")) {
          rec.status = "computing";
          rec.current_step = "fetching_sales";
          rec.progress_pct = 30;
          rec.stage_label = "Confirmed multi-year report; loading sales pages";
          rec.input_requests_json = null;
          rec.request_state_nonce = null;
        } else if (query.includes("progress_pct = $4")) {
          rec.current_step = String(params[2]);
          rec.progress_pct = Number(params[3]);
          rec.stage_label = String(params[4]);
        } else if (query.includes("ELSE 'cancelled'")) {
          if (!["published", "refused", "rejected"].includes(rec.status)) {
            rec.status = "cancelled";
            rec.current_step = "cancelled";
          }
          rec.progress_pct = 100;
          rec.stage_label = "Cancelled";
          rec.cancelled_reason = String(params[2]);
          rec.input_requests_json = null;
          rec.request_state_nonce = null;
        } else if (query.includes("current_step = 'completed'")) {
          rec.status = "published";
          rec.current_step = "completed";
          rec.progress_pct = 100;
          rec.stage_label = "Completed";
          rec.row_count = Number(params[2]);
          rec.summary_json = JSON.parse(String(params[3]));
          rec.published_at = ts;
        } else if (query.includes("status = 'awaiting_approval'")) {
          rec.status = "awaiting_approval";
          rec.current_step = "awaiting_approval";
          rec.progress_pct = 92;
          rec.row_count = Number(params[2]);
          rec.summary_json = JSON.parse(String(params[3]));
        } else if (query.includes("status = 'refused'")) {
          rec.status = "refused";
          rec.current_step = "refused";
          rec.refusal_reason = String(params[2]);
        } else if (query.includes("status = 'published'")) {
          rec.status = "published";
          rec.current_step = "published";
          rec.approved_by_user_id = String(params[2]);
          rec.published_at = ts;
        }
        rec.updated_at = ts;
        return [];
      }
      if (query.includes("FROM public.reports")) {
        const rec = reports.get(`${activeTenant}:${params[1]}`);
        return rec ? [rec] : [];
      }
      return [];
    };

    const wfStore = new Map<
      string,
      {
        params: SalesReportWorkflowParams;
        terminated: boolean;
        sent: Array<{ type: string; payload: ReportApprovalEventPayload | TaskInputUpdateEventPayload }>;
      }
    >();
    const envWithWf: Env = {
      ...typedEnv,
      BETTER_AUTH_SECRET: "iso-test-hmac-secret-14",
      SALES_REPORT_WORKFLOW: {
        create: async (opts: { id?: string; params: SalesReportWorkflowParams }) => {
          const id = opts.id ?? crypto.randomUUID();
          wfStore.set(id, { params: opts.params, terminated: false, sent: [] });
          return { id };
        },
        get: async (id: string) => ({
          id,
          status: async () => ({ status: wfStore.get(id)?.terminated ? "terminated" : "waiting" }),
          terminate: async () => {
            const w = wfStore.get(id);
            if (w) w.terminated = true;
          },
          sendEvent: async (ev: { type: string; payload: ReportApprovalEventPayload | TaskInputUpdateEventPayload }) => {
            wfStore.get(id)?.sent.push(ev);
          },
        }),
      } as unknown as Workflow<SalesReportWorkflowParams>,
    };

    const handlerStarter = createMcpHandler(() => createServer(envWithWf, starterCtx, isoWfSql), {
      route: "/mcp",
      allowedOriginHostnames: "*",
    });
    const handlerApprover = createMcpHandler(() => createServer(envWithWf, approverCtx, isoWfSql), {
      route: "/mcp",
      allowedOriginHostnames: "*",
    });
    const handlerOtherCo = createMcpHandler(() => createServer(envWithWf, otherCoCtx, isoWfSql), {
      route: "/mcp",
      allowedOriginHostnames: "*",
    });

    const startPrompt1 = await callHandler<{ result: { structuredContent: { confirmationToken: string } } }>(
      handlerStarter,
      envWithWf,
      { jsonrpc: "2.0", id: 1101, method: "tools/call", params: { name: "start_sales_report", arguments: { year: 2026 } } }
    );
    const startRes = await callHandler<{ result: { structuredContent: { runId: string } } }>(
      handlerStarter,
      envWithWf,
      {
        jsonrpc: "2.0",
        id: 101,
        method: "tools/call",
        params: {
          name: "start_sales_report",
          arguments: {
            year: 2026,
            confirm: true,
            confirmationToken: startPrompt1.payload.result.structuredContent.confirmationToken,
          },
        },
      }
    );
    const runId1 = startRes.payload.result.structuredContent.runId;

    const makeRunner = (targetRunId: string, cache: Map<string, unknown>): WorkflowStepRunner => ({
      do: async <T>(name: string, configOrFn: unknown, maybeFn?: () => Promise<T>): Promise<T> => {
        const fn = (typeof configOrFn === "function" ? configOrFn : maybeFn) as () => Promise<T>;
        if (cache.has(name)) return cache.get(name) as T;
        const val = await fn();
        cache.set(name, val);
        return val;
      },
      waitForEvent: async <T>() => {
        const ev = wfStore.get(targetRunId)?.sent[0];
        if (!ev) throw new Error("PAUSE_WAIT");
        return { payload: ev.payload as T };
      },
    });

    const cache1 = new Map<string, unknown>();
    await expect(
      executeSalesReportWorkflow(envWithWf, runId1, wfStore.get(runId1)!.params, makeRunner(runId1, cache1), isoWfSql)
    ).rejects.toThrow("PAUSE_WAIT");

    // Non-admin member cannot approve_report (403)
    const memberApprove = await callHandler<{ result: { isError?: boolean; content: Array<{ text: string }> } }>(
      handlerStarter,
      envWithWf,
      { jsonrpc: "2.0", id: 102, method: "tools/call", params: { name: "approve_report", arguments: { runId: runId1 } } }
    );
    expect(memberApprove.payload.result.isError).toBe(true);
    expect(memberApprove.payload.result.content[0].text).toContain("Forbidden (403)");

    // Company B admin cannot inspect or approve Company A's runId
    const crossStatus = await callHandler<{ result: { isError?: boolean; content: Array<{ text: string }> } }>(
      handlerOtherCo,
      envWithWf,
      { jsonrpc: "2.0", id: 103, method: "tools/call", params: { name: "get_report_status", arguments: { runId: runId1 } } }
    );
    expect(crossStatus.payload.result.isError).toBe(true);
    expect(crossStatus.payload.result.content[0].text).toContain("Not found");

    const crossApprove = await callHandler<{ result: { isError?: boolean; content: Array<{ text: string }> } }>(
      handlerOtherCo,
      envWithWf,
      { jsonrpc: "2.0", id: 104, method: "tools/call", params: { name: "approve_report", arguments: { runId: runId1 } } }
    );
    expect(crossApprove.payload.result.isError).toBe(true);
    expect(crossApprove.payload.result.content[0].text).toContain("Not found");

    // Company A admin approves while awaiting_approval -> event recorded
    const okApprove = await callHandler<{ result: { structuredContent: { status: string } } }>(
      handlerApprover,
      envWithWf,
      { jsonrpc: "2.0", id: 105, method: "tools/call", params: { name: "approve_report", arguments: { runId: runId1 } } }
    );
    expect(okApprove.payload.result.structuredContent.status).toBe("approval_sent");
    expect(wfStore.get(runId1)?.sent[0]?.type).toBe(REPORT_APPROVAL_EVENT_TYPE);

    // Demote approver in D1 BETWEEN approve_report and publish-approved-report!
    await typedEnv.DB.prepare("UPDATE member SET role = 'member' WHERE id = 'mem_wf_approver'").run();

    const demotedRes = await executeSalesReportWorkflow(
      envWithWf,
      runId1,
      wfStore.get(runId1)!.params,
      makeRunner(runId1, cache1),
      isoWfSql
    );
    expect(demotedRes.status).toBe("refused");
    expect(demotedRes.refusalReason).toContain("demoted");
    expect(reports.get(`org_iso_wf_a:${runId1}`)?.published_at).toBeNull();
    expect(reports.get(`org_iso_wf_a:${runId1}`)?.status).toBe("refused");

    // Second run: restore approver admin, approve, then remove starter from D1 before publishing -> also refused!
    await typedEnv.DB.prepare("UPDATE member SET role = 'admin' WHERE id = 'mem_wf_approver'").run();
    const startPrompt2 = await callHandler<{ result: { structuredContent: { confirmationToken: string } } }>(
      handlerStarter,
      envWithWf,
      { jsonrpc: "2.0", id: 1106, method: "tools/call", params: { name: "start_sales_report", arguments: { year: 2026 } } }
    );
    const startRes2 = await callHandler<{ result: { structuredContent: { runId: string } } }>(
      handlerStarter,
      envWithWf,
      {
        jsonrpc: "2.0",
        id: 106,
        method: "tools/call",
        params: {
          name: "start_sales_report",
          arguments: {
            year: 2026,
            confirm: true,
            confirmationToken: startPrompt2.payload.result.structuredContent.confirmationToken,
          },
        },
      }
    );
    const runId2 = startRes2.payload.result.structuredContent.runId;
    const cache2 = new Map<string, unknown>();
    await expect(
      executeSalesReportWorkflow(envWithWf, runId2, wfStore.get(runId2)!.params, makeRunner(runId2, cache2), isoWfSql)
    ).rejects.toThrow("PAUSE_WAIT");
    await callHandler(handlerApprover, envWithWf, {
      jsonrpc: "2.0",
      id: 107,
      method: "tools/call",
      params: { name: "approve_report", arguments: { runId: runId2 } },
    });

    await typedEnv.DB.prepare("DELETE FROM member WHERE id = 'mem_wf_starter'").run();
    const removedStarterRes = await executeSalesReportWorkflow(
      envWithWf,
      runId2,
      wfStore.get(runId2)!.params,
      makeRunner(runId2, cache2),
      isoWfSql
    );
    expect(removedStarterRes.status).toBe("refused");
    expect(removedStarterRes.refusalReason).toContain("no longer");
    expect(reports.get(`org_iso_wf_a:${runId2}`)?.published_at).toBeNull();

    // Step 14: tasks/get, tasks/cancel, and tasks/update refuse another company's task ID + cancel when starter is removed while waiting in input_required
    await typedEnv.DB.prepare(
      "INSERT OR IGNORE INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)"
    ).bind("mem_wf_starter_2", "org_iso_wf_a", "usr_wf_starter", "member", now).run();

    const startPromptRes = await callHandler<{ result: { structuredContent: { confirmationToken: string } } }>(
      handlerStarter,
      envWithWf,
      {
        jsonrpc: "2.0",
        id: 1080,
        method: "tools/call",
        params: { name: "generate_sales_report", arguments: { year: 2026, spanMonths: 18 } },
      }
    );
    const isoConfirmToken = startPromptRes.payload.result.structuredContent.confirmationToken;
    const startTaskRes = await callHandler<{ result: { structuredContent: { taskId: string } } }>(
      handlerStarter,
      envWithWf,
      {
        jsonrpc: "2.0",
        id: 108,
        method: "tools/call",
        params: {
          name: "generate_sales_report",
          arguments: { year: 2026, spanMonths: 18, confirm: true, confirmationToken: isoConfirmToken },
        },
      }
    );
    const isoTaskId = startTaskRes.payload.result.structuredContent.taskId;
    const cache3 = new Map<string, unknown>();
    await expect(
      executeSalesReportWorkflow(envWithWf, isoTaskId, wfStore.get(isoTaskId)!.params, makeRunner(isoTaskId, cache3), isoWfSql)
    ).rejects.toThrow("PAUSE_WAIT");

    // Uniform refusal on tasks/get and tasks/cancel for Company B
    const foreignTaskGet = await callHandler<{ error?: { message: string } }>(
      handlerOtherCo,
      envWithWf,
      { jsonrpc: "2.0", id: 109, method: "tasks/get", params: { taskId: isoTaskId } }
    );
    expect(foreignTaskGet.payload.error?.message).toContain("was not found");

    const foreignTaskCancel = await callHandler<{ error?: { message: string } }>(
      handlerOtherCo,
      envWithWf,
      { jsonrpc: "2.0", id: 110, method: "tasks/cancel", params: { taskId: isoTaskId } }
    );
    expect(foreignTaskCancel.payload.error?.message).toContain("was not found");
    expect(wfStore.get(isoTaskId)?.terminated).toBe(false);

    // Same-company different user cannot hijack tasks/update either
    const starterGet = await callHandler<{ result: { requestState: string } }>(
      handlerStarter,
      envWithWf,
      { jsonrpc: "2.0", id: 111, method: "tasks/get", params: { taskId: isoTaskId } }
    );
    const otherUserUpdate = await callHandler<{ error?: { message: string } }>(
      handlerApprover,
      envWithWf,
      {
        jsonrpc: "2.0",
        id: 112,
        method: "tasks/update",
        params: {
          taskId: isoTaskId,
          requestState: starterGet.payload.result.requestState,
          inputResponses: [{ action: "accept", content: { confirmLargeReport: true } }],
        },
      }
    );
    expect(otherUserUpdate.payload.error?.message).toContain("Forbidden");

    // Remove starter from D1 WHILE task waits in input_required -> tasks/update cancels it instead of continuing!
    await typedEnv.DB.prepare("DELETE FROM member WHERE id = 'mem_wf_starter_2'").run();
    const removedUpdateRes = await callHandler<{ result: { status: string; statusMessage: string } }>(
      handlerStarter,
      envWithWf,
      {
        jsonrpc: "2.0",
        id: 113,
        method: "tasks/update",
        params: {
          taskId: isoTaskId,
          requestState: starterGet.payload.result.requestState,
          inputResponses: [{ action: "accept", content: { confirmLargeReport: true } }],
        },
      }
    );
    expect(removedUpdateRes.payload.result.status).toBe("cancelled");
    expect(removedUpdateRes.payload.result.statusMessage).toContain("no longer a member");
    expect(wfStore.get(isoTaskId)?.terminated).toBe(true);
    expect(reports.get(`org_iso_wf_a:${isoTaskId}`)?.status).toBe("cancelled");
  });

  it("isolates Step 15 event outbox, subscriptions, webhook delivery, fallback polling, and runtime D1 checks across companies", async () => {
    const typedEnv = env as Env;
    const suffix = crypto.randomUUID().slice(0, 8);
    const orgA = `org_iso_evt_a_${suffix}`;
    const orgB = `org_iso_evt_b_${suffix}`;
    const userA = `usr_iso_evt_a_${suffix}`;
    const userB = `usr_iso_evt_b_${suffix}`;
    const memA = `mem_iso_evt_a_${suffix}`;
    const nowIso = new Date().toISOString();

    await typedEnv.DB.batch([
      typedEnv.DB.prepare("INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)").bind(
        userA, "Evt A", `evta-${suffix}@a.test`, nowIso, nowIso
      ),
      typedEnv.DB.prepare("INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)").bind(
        userB, "Evt B", `evtb-${suffix}@b.test`, nowIso, nowIso
      ),
      typedEnv.DB.prepare("INSERT INTO organization (id, name, slug, metadata, createdAt) VALUES (?, ?, ?, ?, ?)").bind(
        orgA, "Company A", `comp-a-${suffix}`, JSON.stringify({ tier: "shared" }), nowIso
      ),
      typedEnv.DB.prepare("INSERT INTO organization (id, name, slug, metadata, createdAt) VALUES (?, ?, ?, ?, ?)").bind(
        orgB, "Company B", `comp-b-${suffix}`, JSON.stringify({ tier: "shared" }), nowIso
      ),
      typedEnv.DB.prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'admin', ?)").bind(
        memA, orgA, userA, nowIso
      ),
      typedEnv.DB.prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'admin', ?)").bind(
        `mem_iso_evt_b_${suffix}`, orgB, userB, nowIso
      ),
    ]);

    const ctxA: TenantContext = { orgId: orgA, userId: userA, email: `evta-${suffix}@a.test`, name: "Evt A", role: "admin", tier: "shared" };
    const ctxB: TenantContext = { orgId: orgB, userId: userB, email: `evtb-${suffix}@b.test`, name: "Evt B", role: "admin", tier: "shared" };

    const outbox: Array<Record<string, unknown>> = [];
    const subscribers = new Map<string, { org_id: string; user_id: string }>();
    const deliveries: Array<{ org_id: string; event_id: string; user_id: string }> = [];
    const queued: EventOutboxQueueMessage[] = [];
    let seq = 1;

    const makeIsoEventSql = (tenantOrg: string): SqlRunner => async (query, params = []) => {
      if (query.includes("FROM public.customers")) {
        return tenantOrg === orgA && params[1] === "cust_a" ? [{ customer_id: "cust_a", name: "Alpha Mart" }] : [];
      }
      if (query.includes("FROM public.products")) {
        return tenantOrg === orgA && params[1] === "prod_a"
          ? [{ product_id: "prod_a", name: "Alpha Goods", catalog_price: 200 }]
          : [];
      }
      if (query.includes("FROM public.company_settings")) {
        return [{ currency: "PKR", sales_threshold: 100 }];
      }
      if (query.includes("AS monthly_total")) {
        return tenantOrg === orgA ? [{ monthly_total: 200 }] : [{ monthly_total: 0 }];
      }
      if (query.includes("INSERT INTO public.event_outbox")) {
        const row = {
          org_id: String(params[0]),
          event_id: String(params[1]),
          seq: seq++,
          event_type: query.includes("'order.created'") ? "order.created" : "sales.threshold_reached",
          payload_json: JSON.parse(String(params[2])) as Record<string, unknown>,
          started_by_user_id: String(params[3]),
          status: "pending",
          delivery_attempts: 0,
          last_error: null,
          delivered_at: null,
          created_at: new Date().toISOString(),
        };
        outbox.push(row);
        return [row];
      }
      if (query.includes("DELETE FROM public.event_subscribers")) {
        subscribers.delete(`${params[0]}:${params[1]}`);
        return [];
      }
      if (query.includes("INSERT INTO public.event_subscribers")) {
        subscribers.set(`${params[0]}:${params[1]}`, { org_id: String(params[0]), user_id: String(params[1]) });
        return [];
      }
      if (query.includes("SELECT user_id") && query.includes("FROM public.event_subscribers")) {
        return Array.from(subscribers.values()).filter((s) => s.org_id === String(params[0]));
      }
      if (query.includes("SELECT status") && query.includes("FROM public.event_deliveries")) {
        const hit = deliveries.find((d) => d.org_id === String(params[0]) && d.event_id === String(params[1]));
        return hit ? [{ status: "delivered" }] : [];
      }
      if (query.includes("INSERT INTO public.event_deliveries")) {
        if (query.includes("'failed'")) return [];
        const exists = deliveries.some((d) => d.org_id === String(params[0]) && d.event_id === String(params[1]) && d.user_id === String(params[3]));
        if (exists) return [];
        deliveries.push({ org_id: String(params[0]), event_id: String(params[1]), user_id: String(params[3]) });
        return [{ event_id: String(params[1]) }];
      }
      if (query.includes("FROM public.event_outbox") && query.includes("payload_json->>'month'")) {
        return outbox.filter(
          (r) =>
            r.org_id === String(params[0]) &&
            r.event_type === "sales.threshold_reached" &&
            (r.payload_json as Record<string, unknown>).month === String(params[1]) &&
            Number((r.payload_json as Record<string, unknown>).threshold) === Number(params[2])
        );
      }
      if (query.includes("FROM public.event_outbox") && query.includes("WHERE org_id = $1 AND event_id = $2")) {
        const row = outbox.find((r) => r.org_id === String(params[0]) && r.event_id === String(params[1]));
        return row ? [row] : [];
      }
      if (query.includes("FROM public.event_outbox") && query.includes("status = 'pending'")) {
        return outbox.filter((r) => r.org_id === String(params[0]) && r.status === "pending");
      }
      if (query.includes("FROM public.event_outbox")) {
        return outbox.filter((r) => r.org_id === String(params[0]));
      }
      return [];
    };

    const envWithEventsQueue: Env = {
      ...typedEnv,
      BETTER_AUTH_SECRET: "iso-events-secret",
      EVENTS_QUEUE: {
        send: async (msg: EventOutboxQueueMessage) => {
          queued.push(msg);
        },
        sendBatch: async () => {},
      } as unknown as Queue<EventOutboxQueueMessage>,
    };

    const handlerA = createMcpHandler(() => createServer(envWithEventsQueue, ctxA, makeIsoEventSql(orgA)), {
      route: "/mcp",
      allowedOriginHostnames: "*",
    });
    const handlerB = createMcpHandler(() => createServer(envWithEventsQueue, ctxB, makeIsoEventSql(orgB)), {
      route: "/mcp",
      allowedOriginHostnames: "*",
    });

    // Company B subscribes with a webhook URL; Company A creates an order crossing threshold
    const origFetch = globalThis.fetch;
    const calledUrls: string[] = [];
    try {
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        calledUrls.push(String(input));
        return new Response("ok", { status: 200 });
      }) as typeof fetch;

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await callHandler<any>(handlerB, envWithEventsQueue, {
        jsonrpc: "2.0",
        id: 201,
        method: "events/subscribe",
        params: {
          eventTypes: ["order.created", "sales.threshold_reached"],
          deliveryMode: "webhook",
          webhookUrl: "https://company-b.example.com/events",
        },
      });

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const orderARes = await callHandler<any>(handlerA, envWithEventsQueue, {
        jsonrpc: "2.0",
        id: 202,
        method: "tools/call",
        params: {
          name: "create_order",
          arguments: { customerId: "cust_a", orderDate: "2026-12-06", items: [{ productId: "prod_a", quantity: 1 }] },
          _meta: MODERN_META,
        },
      });
      const eventIdsA = orderARes.payload.result.structuredContent.eventsEmitted as Array<{ eventId: string }>;
      expect(eventIdsA.length).toBe(2);

      // Process Company A's events -> MUST NOT deliver to Company B's subscriber or webhook
      await handleEventOutboxBatch(
        {
          queue: EVENTS_QUEUE_NAME,
          messages: queued.map((body, idx) => ({ id: `iso_${idx}`, timestamp: new Date(), body, attempts: 1, ack: () => {}, retry: () => {} })),
          ackAll: () => {},
          retryAll: () => {},
        } as unknown as MessageBatch<EventOutboxQueueMessage>,
        envWithEventsQueue,
        makeIsoEventSql(orgA)
      );
      expect(calledUrls).toHaveLength(0);
      expect(deliveries.some((d) => d.org_id === orgB)).toBe(false);

      // Company B polling events/poll, list_recent_events, or calling react_to_event on Company A's eventId sees nothing
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const pollB = await callHandler<any>(handlerB, envWithEventsQueue, {
        jsonrpc: "2.0",
        id: 203,
        method: "events/poll",
        params: {},
      });
      expect(pollB.payload.result.events).toHaveLength(0);

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const fallbackB = await callHandler<any>(handlerB, envWithEventsQueue, {
        jsonrpc: "2.0",
        id: 204,
        method: "tools/call",
        params: { name: "list_recent_events", arguments: {}, _meta: MODERN_META },
      });
      expect(fallbackB.payload.result.structuredContent.events).toHaveLength(0);

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const reactB = await callHandler<any>(handlerB, envWithEventsQueue, {
        jsonrpc: "2.0",
        id: 205,
        method: "tools/call",
        params: { name: "react_to_event", arguments: { eventId: eventIdsA[0].eventId }, _meta: MODERN_META },
      });
      expect(reactB.payload.result.isError).toBe(true);
      expect(reactB.payload.result.content[0].text).toContain("Not found");

      // Removing a subscribed Company A member from D1 skips & purges their webhook before delivery
      const removedSubUserId = `usr_iso_sub_removed_${suffix}`;
      const removedSubMemId = `mem_iso_sub_removed_${suffix}`;
      await typedEnv.DB.batch([
        typedEnv.DB.prepare("INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)").bind(
          removedSubUserId, "Removed Sub", `remsub-${suffix}@a.test`, nowIso, nowIso
        ),
        typedEnv.DB.prepare("INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'member', ?)").bind(
          removedSubMemId, orgA, removedSubUserId, nowIso
        ),
      ]);
      const removedSubCtx: TenantContext = { orgId: orgA, userId: removedSubUserId, email: `remsub-${suffix}@a.test`, name: "Removed Sub", role: "member", tier: "shared" };
      const handlerSubRemoved = createMcpHandler(() => createServer(envWithEventsQueue, removedSubCtx, makeIsoEventSql(orgA)), {
        route: "/mcp",
        allowedOriginHostnames: "*",
      });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await callHandler<any>(handlerSubRemoved, envWithEventsQueue, {
        jsonrpc: "2.0",
        id: 206,
        method: "events/subscribe",
        params: {
          eventTypes: ["order.created"],
          deliveryMode: "webhook",
          webhookUrl: "https://ex-member.example.com/hook",
        },
      });
      await typedEnv.DB.prepare("DELETE FROM member WHERE id = ?").bind(removedSubMemId).run();
      await processEventOutboxMessage(envWithEventsQueue, queued[1], makeIsoEventSql(orgA));
      expect(calledUrls.some((u) => u.includes("ex-member.example.com"))).toBe(false);

      // Removing Company A's starter user from D1 causes Queue consumer to refuse delivery at runtime
      await typedEnv.DB.prepare("DELETE FROM member WHERE id = ?").bind(memA).run();
      const refusedRes = await processEventOutboxMessage(envWithEventsQueue, queued[0], makeIsoEventSql(orgA));
      expect(refusedRes.outcome).toBe("refused");
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("refuses cross-company confirmationToken and requestState replays on destructive tools (Step 16)", async () => {
    const typedEnv = env as Env;
    const secEnv: Env = {
      ...typedEnv,
      BETTER_AUTH_SECRET: "iso-step17-auth-secret-32-bytes-minimum",
      REQUEST_STATE_SECRET: "iso-step16-request-state-secret-32-min",
    };

    const ctxCoA: TenantContext = {
      orgId: "org_iso_conf_a",
      userId: "usr_conf_a",
      email: "a@confa.test",
      name: "Admin A",
      role: "admin",
      tier: "shared",
    };
    const ctxCoB: TenantContext = {
      orgId: "org_iso_conf_b",
      userId: "usr_conf_b",
      email: "b@confb.test",
      name: "Admin B",
      role: "admin",
      tier: "shared",
    };

    const sharedOrders = new Map<string, { org_id: string; order_id: string; status: string }>([
      ["ORD-ISO-9001", { org_id: "org_iso_conf_b", order_id: "ORD-ISO-9001", status: "pending" }],
      ["ORD-ISO-1001", { org_id: "org_iso_conf_a", order_id: "ORD-ISO-1001", status: "pending" }],
    ]);

    const makeConfSql = (tenantOrg: string): SqlRunner => async (query, params = []) => {
      if (query.includes("FROM public.orders o") && query.includes("o.order_id = $2")) {
        const o = sharedOrders.get(String(params[1]));
        if (!o || o.org_id !== tenantOrg) return [];
        return [{
          order_id: o.order_id,
          order_date: "2026-12-06",
          status: o.status,
          customer_id: "cust_x",
          customer_name: "Customer X",
          city: "Karachi",
          order_total: 100,
        }];
      }
      if (query.includes("FROM public.order_items oi")) return [];
      if (query.includes("SELECT order_id, status") && query.includes("FROM public.orders")) {
        const o = sharedOrders.get(String(params[1]));
        return o && o.org_id === tenantOrg ? [{ order_id: o.order_id, status: o.status }] : [];
      }
      if (query.includes("UPDATE public.orders") && query.includes("SET status = 'cancelled'")) {
        const o = sharedOrders.get(String(params[1]));
        if (o && o.org_id === tenantOrg) o.status = "cancelled";
        return [];
      }
      return [];
    };

    const handlerA = createMcpHandler(() => createServer(secEnv, ctxCoA, makeConfSql("org_iso_conf_a")), {
      route: "/mcp",
      allowedOriginHostnames: "*",
    });
    const handlerB = createMcpHandler(() => createServer(secEnv, ctxCoB, makeConfSql("org_iso_conf_b")), {
      route: "/mcp",
      allowedOriginHostnames: "*",
    });

    // Company A obtains a two-call confirmationToken for ORD-ISO-1001
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const step1A = await callHandler<any>(handlerA, secEnv, {
      jsonrpc: "2.0",
      id: 301,
      method: "tools/call",
      params: { name: "cancel_order", arguments: { orderId: "ORD-ISO-1001" } },
    });
    const tokenFromA = step1A.payload.result.structuredContent.confirmationToken as string;
    expect(tokenFromA).toMatch(/^v1\./);

    // Company B attempts to replay Company A's confirmationToken on ORD-ISO-9001 -> REFUSED!
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const replayOnB = await callHandler<any>(handlerB, secEnv, {
      jsonrpc: "2.0",
      id: 302,
      method: "tools/call",
      params: {
        name: "cancel_order",
        arguments: {
          orderId: "ORD-ISO-9001",
          confirmTarget: "ORD-ISO-9001",
          confirmationToken: tokenFromA,
        },
      },
    });
    expect(replayOnB.payload.result.isError).toBe(true);
    expect(sharedOrders.get("ORD-ISO-9001")?.status).toBe("pending");
    expect(sharedOrders.get("ORD-ISO-1001")?.status).toBe("pending");
  });

  it("isolates Step 20 KPI cards, multi-store dashboard overview, and recent imports across tenants and users", async () => {
    const typedEnv = env as Env;
    const ctxCoA: TenantContext = {
      orgId: "org_dash_a",
      userId: "usr_dash_a1",
      email: "a1@dash.test",
      name: "Alice Dash",
      role: "admin",
      tier: "shared",
    };
    const ctxCoB: TenantContext = {
      orgId: "org_dash_b",
      userId: "usr_dash_b1",
      email: "b1@dash.test",
      name: "Bob Dash",
      role: "admin",
      tier: "shared",
    };

    const makeDashSql = (tenantOrg: string, tenantUser: string): SqlRunner => async (query) => {
      if (query.includes("FROM public.company_settings")) {
        return [{ currency: "USD", sales_threshold: tenantOrg === "org_dash_a" ? 5000 : 9000 }];
      }
      if (query.includes("AS active_orders")) {
        return [
          {
            active_orders: tenantOrg === "org_dash_a" ? 4 : 1,
            completed_orders: tenantOrg === "org_dash_a" ? 3 : 1,
            pending_orders: tenantOrg === "org_dash_a" ? 1 : 0,
            total_units: tenantOrg === "org_dash_a" ? 40 : 5,
            total_revenue: tenantOrg === "org_dash_a" ? 2450 : 120,
          },
        ];
      }
      if (query.includes("AS prev_revenue")) {
        return [{ prev_revenue: tenantOrg === "org_dash_a" ? 2000 : 100 }];
      }
      if (query.includes("AS product_name") && query.includes("FROM public.orders o")) {
        return [{ product_name: `${tenantOrg}-Product`, revenue: tenantOrg === "org_dash_a" ? 1500 : 120 }];
      }
      if (query.includes("AS customer_name") && query.includes("FROM public.orders o")) {
        return [{ customer_name: `${tenantOrg}-Customer`, revenue: tenantOrg === "org_dash_a" ? 1500 : 120 }];
      }
      if (query.includes("FROM public.imports")) {
        return [
          {
            import_id: `imp_${tenantOrg}_${tenantUser}`,
            status: "queued",
            total_rows: 10,
            done_rows: 4,
            failed_rows: 0,
            created_at: "2026-12-06T12:00:00Z",
            updated_at: "2026-12-06T12:00:00Z",
          },
        ];
      }
      if (query.includes("FROM public.reports")) {
        return [{ active_count: 1, awaiting_count: 0, latest_run_id: `rpt_${tenantOrg}`, latest_status: "running" }];
      }
      return [];
    };

    const handlerA = createMcpHandler(() => createServer(typedEnv, ctxCoA, makeDashSql("org_dash_a", "usr_dash_a1")), {
      route: "/mcp",
      allowedOriginHostnames: "*",
    });
    const handlerB = createMcpHandler(() => createServer(typedEnv, ctxCoB, makeDashSql("org_dash_b", "usr_dash_b1")), {
      route: "/mcp",
      allowedOriginHostnames: "*",
    });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const kpiResA = await callHandler<any>(handlerA, typedEnv, {
      jsonrpc: "2.0",
      id: 401,
      method: "tools/call",
      params: { name: "get_sales_kpis", arguments: { period: "last_quarter" } },
    });
    expect(kpiResA.payload.result.structuredContent.orgId).toBe("org_dash_a");
    expect(kpiResA.payload.result.structuredContent.totalRevenue).toBe(2450);
    expect(kpiResA.payload.result.structuredContent.topProduct.name).toBe("org_dash_a-Product");

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const kpiResB = await callHandler<any>(handlerB, typedEnv, {
      jsonrpc: "2.0",
      id: 402,
      method: "tools/call",
      params: { name: "get_sales_kpis", arguments: { period: "last_quarter" } },
    });
    expect(kpiResB.payload.result.structuredContent.orgId).toBe("org_dash_b");
    expect(kpiResB.payload.result.structuredContent.totalRevenue).toBe(120);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const overviewA = await callHandler<any>(handlerA, typedEnv, {
      jsonrpc: "2.0",
      id: 403,
      method: "tools/call",
      params: { name: "get_dashboard_overview", arguments: {} },
    });
    expect(overviewA.payload.result.structuredContent.kind).toBe("dashboard_overview");
    expect(overviewA.payload.result.structuredContent.queueImports.latestImportId).toBe("imp_org_dash_a_usr_dash_a1");
    expect(overviewA.payload.result.structuredContent.workflowReports.latestRunId).toBe("rpt_org_dash_a");

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const importsB = await callHandler<any>(handlerB, typedEnv, {
      jsonrpc: "2.0",
      id: 404,
      method: "tools/call",
      params: { name: "list_recent_imports", arguments: { status: "pending" } },
    });
    expect(importsB.payload.result.structuredContent.imports[0].importId).toBe("imp_org_dash_b_usr_dash_b1");

    // Verify ui://stockroom/kpi-card.html resource renders compiled KpiCard HTML
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const kpiHtml = await callHandler<any>(handlerA, typedEnv, {
      jsonrpc: "2.0",
      id: 405,
      method: "resources/read",
      params: { uri: "ui://stockroom/kpi-card.html" },
    });
    expect(kpiHtml.payload.result.contents[0].text).toContain("Stockroom Sales KPI Card");
  });
});
