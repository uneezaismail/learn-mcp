import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import authMigrationSql from "../migrations/0001_better_auth.sql?raw";
import ssoMigrationSql from "../migrations/0002_sso.sql?raw";
import { resolveTenantContext } from "../src/auth";
import worker, { type Env } from "../src/index";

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

describe("Step 07 Multi-Tenant Server Endpoints, D1 Auth, and Invitations (workerd)", () => {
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
    };
    expect(data.status).toBe("healthy");
    expect(data.name).toBe("learn-mcp-step-07");
    expect(data.auth).toContain("Enterprise SSO");
    expect(data.tenancy).toContain("TENANT_KV");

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
});
