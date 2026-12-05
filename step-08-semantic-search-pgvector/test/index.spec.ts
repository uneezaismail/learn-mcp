import { env } from "cloudflare:test";
import { createMcpHandler } from "agents/mcp/server";
import { beforeAll, describe, expect, it } from "vitest";
import authMigrationSql from "../migrations/0001_better_auth.sql?raw";
import ssoMigrationSql from "../migrations/0002_sso.sql?raw";
import pgvectorMigrationSql from "../db/migrations/009_pgvector_policies.sql?raw";
import { resolveTenantContext } from "../src/auth";
import type { SqlRunner } from "../src/db";
import {
  EMBEDDING_DIMENSIONS,
  cosineSimilarity,
  embedTexts,
  formatPgVector,
  splitPolicyIntoPassages,
} from "../src/embeddings";
import worker, { createServer, type Env } from "../src/index";
import type { TenantContext } from "../src/tenant";

const MCP_HEADERS = {
  "Content-Type": "application/json",
  Accept: "application/json, text/event-stream",
  "Mcp-Protocol-Version": "2026-07-28",
  Host: "localhost",
};

const MODERN_META = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "vitest-step08-client", version: "1.0.0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

function parsePgVec(literal: string): number[] {
  return literal
    .slice(1, -1)
    .split(",")
    .map((n) => Number(n));
}

async function callMcpTool<T>(
  handler: ReturnType<typeof createMcpHandler>,
  workerEnv: Env,
  id: number,
  name: string,
  args: Record<string, unknown>
): Promise<T> {
  const req = new Request("http://localhost/mcp", {
    method: "POST",
    headers: {
      ...MCP_HEADERS,
      "Mcp-Method": "tools/call",
      "Mcp-Name": name,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name, arguments: args, _meta: MODERN_META },
    }),
  });
  const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
  const res = await handler(req, workerEnv, ctx);
  const text = await res.text();
  const dataLine = text
    .split(/\r?\n/)
    .find((line) => line.startsWith("data:"))
    ?.slice("data:".length)
    .trim();
  return JSON.parse(dataLine || text) as T;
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

describe("Step 08 Semantic Search, pgvector & Auth Endpoints (workerd)", () => {
  it("serves /health, OAuth PRM metadata, /login SSO UI, /consent picker, /invitations, and 401 on unauth /mcp", async () => {
    const typedEnv = env as Env;
    const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;

    const healthRes = await worker.fetch(new Request("http://localhost/health"), typedEnv, ctx);
    expect(healthRes.status).toBe(200);
    const data = (await healthRes.json()) as {
      status: string;
      name: string;
      auth: string;
      tenancy: string;
      semanticSearch: string;
    };
    expect(data.status).toBe("healthy");
    expect(data.name).toBe("learn-mcp-step-08");
    expect(data.auth).toContain("Enterprise SSO");
    expect(data.tenancy).toContain("TENANT_KV");
    expect(data.semanticSearch).toContain("pgvector");
    expect(data.semanticSearch).toContain("@cf/baai/bge-m3");

    const prmRes = await worker.fetch(
      new Request("http://localhost/.well-known/oauth-protected-resource/mcp"),
      typedEnv,
      ctx
    );
    expect(prmRes.status).toBe(200);
    const prm = (await prmRes.json()) as { scopes_supported?: string[] };
    expect(prm.scopes_supported).toContain("sales:read");
    expect(prm.scopes_supported).toContain("sales:write");

    const unauthMcp = await worker.fetch(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
      typedEnv,
      ctx
    );
    expect(unauthMcp.status).toBe(401);
    expect(unauthMcp.headers.get("WWW-Authenticate")).toContain("resource_metadata=");

    const loginHtml = await (
      await worker.fetch(new Request("http://localhost/login"), typedEnv, ctx)
    ).text();
    expect(loginHtml).toContain("/api/auth/sign-in/sso");

    const consentHtml = await (
      await worker.fetch(new Request("http://localhost/consent?client_id=test&scope=sales:read"), typedEnv, ctx)
    ).text();
    expect(consentHtml).toContain("/api/tenant/my-companies");
    expect(consentHtml).toContain("/api/auth/organization/set-active");

    const invHtml = await (
      await worker.fetch(new Request("http://localhost/invitations"), typedEnv, ctx)
    ).text();
    expect(invHtml).toContain("verified email");
  });

  it("resolves shared and enterprise tiers from D1 organization metadata and enforces SSO domain verification", async () => {
    const typedEnv = env as Env;
    const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
    const now = new Date().toISOString();

    await typedEnv.DB.batch([
      typedEnv.DB.prepare(
        "INSERT INTO organization (id, name, slug, metadata, createdAt) VALUES (?, ?, ?, ?, ?)"
      ).bind("org_s1", "Shared Distributor", "shared-dist", JSON.stringify({ tier: "shared" }), now),
      typedEnv.DB.prepare(
        "INSERT INTO organization (id, name, slug, metadata, createdAt) VALUES (?, ?, ?, ?, ?)"
      ).bind("org_e1", "Enterprise Retailer", "ent-retailer", JSON.stringify({ tier: "enterprise" }), now),
      typedEnv.DB.prepare(
        "INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)"
      ).bind("usr_dual", "Dual User", "dual@stockroom.test", now, now),
      typedEnv.DB.prepare(
        "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)"
      ).bind("mem_d1", "org_s1", "usr_dual", "admin", now),
      typedEnv.DB.prepare(
        "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)"
      ).bind("mem_d2", "org_e1", "usr_dual", "member", now),
    ]);

    const sharedCtx = await resolveTenantContext(typedEnv, "usr_dual", "org_s1");
    expect("error" in sharedCtx).toBe(false);
    if (!("error" in sharedCtx)) {
      expect(sharedCtx.tier).toBe("shared");
      expect(sharedCtx.role).toBe("admin");
    }

    const entCtx = await resolveTenantContext(typedEnv, "usr_dual", "org_e1");
    expect("error" in entCtx).toBe(false);
    if (!("error" in entCtx)) {
      expect(entCtx.tier).toBe("enterprise");
      expect(entCtx.role).toBe("member");
    }

    const ssoProviders = await worker.fetch(
      new Request("http://localhost/api/auth/sso/providers"),
      typedEnv,
      ctx
    );
    expect(ssoProviders.status).toBe(401);
  });

  it("produces 1024-dim L2-normalized embeddings, rejects bad dimensions, and splits rules cleanly", async () => {
    const [qVec, matchVec, offTopicVec] = await embedTexts([
      "introductory rebate for first order customers",
      "First-time customer orders receive an automatic 15% introductory discount up to $500.",
      "office Wi-Fi password for visiting guests",
    ]);

    expect(qVec).toHaveLength(EMBEDDING_DIMENSIONS);
    expect(cosineSimilarity(qVec, matchVec)).toBeGreaterThan(cosineSimilarity(qVec, offTopicVec));
    expect(() => formatPgVector([1, 2, 3])).toThrow("expected 1024");

    const passages = splitPolicyIntoPassages("# Comment heading\n\nRule A\nRule B\n");
    expect(passages).toEqual([
      { lineNo: 1, content: "Rule A" },
      { lineNo: 2, content: "Rule B" },
    ]);
  });

  it("handles search_sales_policy (cite + abstain), find_products (semantic + SKU), and add_policy_document (admin vs 403 member)", async () => {
    const typedEnv = env as Env;
    const adminCtx: TenantContext = {
      orgId: "org_step08_admin",
      userId: "usr_s8_1",
      email: "admin@s8.test",
      name: "Admin S8",
      role: "admin",
      tier: "shared",
    };
    const memberCtx: TenantContext = { ...adminCtx, userId: "usr_s8_2", role: "member" };

    const policyRows: Array<{ documentId: string; title: string; lineNo: number; content: string; embedding: number[] }> = [];
    const ruleTexts = [
      "First-time customer orders receive an automatic 15% introductory discount up to $500.",
      "Opened food packages cannot be refunded unless damaged during transit.",
    ];
    const [r1Vec, r2Vec] = await embedTexts(ruleTexts);
    policyRows.push(
      { documentId: "discount_policy.md", title: "Discount Policy", lineNo: 1, content: ruleTexts[0], embedding: r1Vec },
      { documentId: "return_policy.md", title: "Return Policy", lineNo: 1, content: ruleTexts[1], embedding: r2Vec }
    );

    const [coldVec, riceVec] = await embedTexts([
      "Vaccine Cold-Chain Cooler Box: Insulated medical transport cooler keeping vaccines chilled for 72 hours.",
      "Basmati Rice 5kg: Aged long-grain aromatic basmati rice bag for commercial kitchens.",
    ]);

    const productRows = [
      {
        org_id: "org_step08_admin",
        product_id: "prod_coldbox",
        name: "Vaccine Cold-Chain Cooler Box",
        category: "Cold Storage",
        catalog_price: 89.0,
        description: "Insulated medical transport cooler keeping vaccines and temperature-sensitive biologics chilled at 2-8C for 72 hours.",
        embedding: coldVec,
      },
      {
        org_id: "org_step08_admin",
        product_id: "prod_rice",
        name: "Basmati Rice 5kg",
        category: "Grains & Staples",
        catalog_price: 21.0,
        description: "Aged long-grain aromatic basmati rice bag for restaurants and wholesale kitchens.",
        embedding: riceVec,
      },
    ];

    const sqlRunner: SqlRunner = async (query, params = []) => {
      if (query.includes("FROM public.policy_passages p")) {
        const qVec = parsePgVec(String(params[1]));
        return policyRows
          .map((r) => ({
            document_id: r.documentId,
            title: r.title,
            line_no: r.lineNo,
            content: r.content,
            similarity: Number(cosineSimilarity(qVec, r.embedding).toFixed(4)),
          }))
          .sort((a, b) => b.similarity - a.similarity)
          .slice(0, 3);
      }
      if (query.includes("FROM public.products p")) {
        const qVec = parsePgVec(String(params[1]));
        const likePattern = String(params[2]).replace(/%/g, "").toLowerCase();
        return productRows
          .map((p) => ({
            product_id: p.product_id,
            name: p.name,
            category: p.category,
            catalog_price: p.catalog_price,
            description: p.description,
            similarity:
              p.product_id.toLowerCase().includes(likePattern) ||
              p.name.toLowerCase().includes(likePattern)
                ? 0.99
                : Number(cosineSimilarity(qVec, p.embedding).toFixed(4)),
          }))
          .sort((a, b) => b.similarity - a.similarity)
          .slice(0, 3);
      }
      if (query.includes("DELETE FROM public.policy_documents")) {
        const docId = String(params[1]);
        for (let i = policyRows.length - 1; i >= 0; i--) {
          if (policyRows[i].documentId === docId) policyRows.splice(i, 1);
        }
        return [];
      }
      if (query.includes("INSERT INTO public.policy_passages")) {
        const docId = String(params[1]);
        for (let i = 2; i < params.length; i += 3) {
          policyRows.push({
            documentId: docId,
            title: "Custom Policy",
            lineNo: Number(params[i]),
            content: String(params[i + 1]),
            embedding: parsePgVec(String(params[i + 2])),
          });
        }
        return [];
      }
      return [];
    };

    const adminHandler = createMcpHandler(() => createServer(typedEnv, adminCtx, sqlRunner), {
      route: "/mcp",
      allowedOriginHostnames: "*",
    });
    const memberHandler = createMcpHandler(() => createServer(typedEnv, memberCtx, sqlRunner), {
      route: "/mcp",
      allowedOriginHostnames: "*",
    });

    const discountHit = await callMcpTool<{
      result: { structuredContent: { abstained: boolean; passages: Array<{ documentId: string; lineNo: number }> } };
    }>(adminHandler, typedEnv, 1, "search_sales_policy", {
      query: "What discount do first-time customers get on their first order?",
    });
    expect(discountHit.result.structuredContent.abstained).toBe(false);
    expect(discountHit.result.structuredContent.passages[0].documentId).toBe("discount_policy.md");
    expect(discountHit.result.structuredContent.passages[0].lineNo).toBe(1);

    const wifiAbstain = await callMcpTool<{
      result: { structuredContent: { abstained: boolean; passages: unknown[] } };
    }>(adminHandler, typedEnv, 2, "search_sales_policy", {
      query: "What is the office Wi-Fi password for guests?",
    });
    expect(wifiAbstain.result.structuredContent.abstained).toBe(true);
    expect(wifiAbstain.result.structuredContent.passages).toHaveLength(0);

    const semanticProduct = await callMcpTool<{
      result: { structuredContent: { products: Array<{ productId: string }> } };
    }>(adminHandler, typedEnv, 3, "find_products", {
      query: "something for keeping vaccines cold",
    });
    expect(semanticProduct.result.structuredContent.products[0].productId).toBe("prod_coldbox");

    const skuProduct = await callMcpTool<{
      result: { structuredContent: { products: Array<{ productId: string; similarity: number }> } };
    }>(adminHandler, typedEnv, 4, "find_products", {
      query: "prod_rice",
    });
    expect(skuProduct.result.structuredContent.products[0].productId).toBe("prod_rice");
    expect(skuProduct.result.structuredContent.products[0].similarity).toBe(0.99);

    const memberAttempt = await callMcpTool<{
      result: { isError?: boolean; content: Array<{ text: string }> };
    }>(memberHandler, typedEnv, 5, "add_policy_document", {
      documentId: "shipping_policy.md",
      title: "Shipping Policy",
      content: "Orders ship within 24 hours.",
    });
    expect(memberAttempt.result.isError).toBe(true);
    expect(memberAttempt.result.content[0].text).toContain("Forbidden (403)");

    const adminSaved = await callMcpTool<{
      result: { isError?: boolean; structuredContent: { documentId: string; passageCount: number } };
    }>(adminHandler, typedEnv, 6, "add_policy_document", {
      documentId: "shipping_policy.md",
      title: "Shipping Policy",
      content: "Orders over $300 receive free refrigerated courier delivery.\nExpress air freight takes 2 business days.",
    });
    expect(adminSaved.result.isError).toBeUndefined();
    expect(adminSaved.result.structuredContent.documentId).toBe("shipping_policy.md");
    expect(adminSaved.result.structuredContent.passageCount).toBe(2);

    const oversized = await callMcpTool<{
      result: { isError?: boolean; content: Array<{ text: string }> };
    }>(adminHandler, typedEnv, 7, "add_policy_document", {
      documentId: "huge.md",
      title: "Huge Policy",
      content: Array.from({ length: 101 }, (_, i) => `Rule ${i + 1}`).join("\n"),
    });
    expect(oversized.result.isError).toBe(true);
    expect(oversized.result.content[0].text).toContain("100-rule limit");
  });

  it("defines 1024-dim HNSW pgvector tables and FORCE ROW LEVEL SECURITY in 009_pgvector_policies.sql", () => {
    expect(pgvectorMigrationSql).toContain("CREATE EXTENSION IF NOT EXISTS vector;");
    expect(pgvectorMigrationSql).toContain("vector(1024)");
    expect(pgvectorMigrationSql).toContain("USING hnsw (embedding vector_cosine_ops)");
    expect(pgvectorMigrationSql).toContain("FORCE ROW LEVEL SECURITY");
    expect(pgvectorMigrationSql).toContain("org_id = NULLIF(current_setting('app.tenant_id', true), '')");
  });
});
