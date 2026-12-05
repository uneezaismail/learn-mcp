import { env } from "cloudflare:test";
import { createMcpHandler } from "agents/mcp/server";
import { beforeAll, describe, expect, it, vi } from "vitest";
import migrationSql from "../migrations/0001_better_auth.sql?raw";
import ssoMigrationSql from "../migrations/0002_sso.sql?raw";
import { resolveTenantContext, type AuthContext } from "../src/auth";
import { fetchClientMetadataResource } from "../src/cimd-fetch";
import worker, { createServer, getUserNoteKey, getUserNotePrefix, type Env } from "../src/index";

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

beforeAll(async () => {
  for (const sql of [migrationSql, ssoMigrationSql]) {
    const statements = sql
      .split(/;\s*(?:\r?\n|$)/)
      .map((s: string) => s.trim())
      .filter((s: string) => s.length > 0);
    for (const stmt of statements) {
      await (env as Env).DB.prepare(stmt).run();
    }
  }
});

describe("Step 04 Auth & Per-User Notes MCP Server (workerd + D1 + KV)", () => {
  it("returns healthy status on /health", async () => {
    const req = new Request("http://localhost/health");
    const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
    const res = await worker.fetch(req, env as Env, ctx);
    expect(res.status).toBe(200);
    const data = (await res.json()) as { status: string; name: string; auth: string };
    expect(data.status).toBe("healthy");
    expect(data.name).toBe("learn-mcp-step-04");
    expect(data.auth).toContain("Better Auth");
  });

  it("rejects unauthenticated /mcp requests with 401 and WWW-Authenticate discovery header", async () => {
    const req = new Request("http://localhost/mcp", {
      method: "POST",
      headers: MCP_HEADERS,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: { _meta: MODERN_META },
      }),
    });
    const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
    const res = await worker.fetch(req, env as Env, ctx);
    expect(res.status).toBe(401);
    const wwwAuth = res.headers.get("WWW-Authenticate");
    expect(wwwAuth).toBeTruthy();
    expect(wwwAuth).toContain("resource_metadata=");
  });

  it("exposes RFC 9728 protected-resource metadata", async () => {
    const req = new Request("http://localhost/.well-known/oauth-protected-resource/mcp");
    const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
    const res = await worker.fetch(req, env as Env, ctx);
    expect(res.status).toBe(200);
    const meta = (await res.json()) as { resource?: string; authorization_servers?: string[] };
    expect(meta.resource).toContain("/mcp");
    expect(Array.isArray(meta.authorization_servers)).toBe(true);
  }, 10000);

  it("isolates notes in KV per orgId and userId across real SDK v2 MCP handlers", async () => {
    const typedEnv = env as Env;
    const userA: AuthContext = {
      userId: "user_a",
      email: "a@stockroom.test",
      name: "User A",
      orgId: "org_alpha",
      role: "admin",
    };
    const userB: AuthContext = {
      userId: "user_b",
      email: "b@stockroom.test",
      name: "User B",
      orgId: "org_alpha",
      role: "member",
    };

    expect(getUserNotePrefix(userA)).toBe("org:org_alpha:user:user_a:note:");
    expect(getUserNoteKey(userA, "note_1")).toBe("org:org_alpha:user:user_a:note:note_1");

    const handlerA = createMcpHandler(() => createServer(typedEnv, userA), {
      route: "/mcp",
      allowedOriginHostnames: "*",
    });
    const handlerB = createMcpHandler(() => createServer(typedEnv, userB), {
      route: "/mcp",
      allowedOriginHostnames: "*",
    });

    const created = await callHandler<{
      result: { structuredContent: { id: string; orgId: string; userId: string } };
    }>(handlerA, typedEnv, {
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: {
        name: "create_note",
        arguments: { title: "User A Private Note", content: "Only User A sees this." },
      },
    });
    expect(created.status).toBe(200);
    const noteId = created.payload.result.structuredContent.id;

    const listB = await callHandler<{
      result: { structuredContent: { total: number } };
    }>(handlerB, typedEnv, {
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: { name: "list_notes", arguments: { limit: 20 } },
    });
    expect(listB.status).toBe(200);
    expect(listB.payload.result.structuredContent.total).toBe(0);

    const getB = await callHandler<{
      result: { isError?: boolean; content: Array<{ text: string }> };
    }>(handlerB, typedEnv, {
      jsonrpc: "2.0",
      id: 12,
      method: "tools/call",
      params: { name: "get_note", arguments: { id: noteId } },
    });
    expect(getB.status).toBe(200);
    expect(getB.payload.result.isError).toBe(true);
    expect(getB.payload.result.content[0].text).toContain("was not found for your account");

    const delB = await callHandler<{
      result: { isError?: boolean };
    }>(handlerB, typedEnv, {
      jsonrpc: "2.0",
      id: 13,
      method: "tools/call",
      params: { name: "delete_note", arguments: { id: noteId } },
    });
    expect(delB.status).toBe(200);
    expect(delB.payload.result.isError).toBe(true);

    const readResourceB = await callHandler<{
      error?: { code: number; message: string };
    }>(handlerB, typedEnv, {
      jsonrpc: "2.0",
      id: 14,
      method: "resources/read",
      params: { uri: `note://${noteId}` },
    });
    expect(readResourceB.payload.error).toBeDefined();
  });

  it("enforces admin role in list_company_members and reflects D1 membership changes immediately", async () => {
    const typedEnv = env as Env;
    const now = new Date().toISOString();

    await typedEnv.DB.batch([
      typedEnv.DB.prepare(
        "INSERT INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)"
      ).bind("org_d1_test", "Stockroom Test Co", "stockroom-test-co", now),
      typedEnv.DB.prepare(
        "INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)"
      ).bind("usr_admin_1", "Admin One", "admin1@stockroom.test", now, now),
      typedEnv.DB.prepare(
        "INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)"
      ).bind("usr_member_1", "Member One", "member1@stockroom.test", now, now),
      typedEnv.DB.prepare(
        "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)"
      ).bind("mem_a1", "org_d1_test", "usr_admin_1", "admin", now),
      typedEnv.DB.prepare(
        "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)"
      ).bind("mem_m1", "org_d1_test", "usr_member_1", "member", now),
    ]);

    const adminCtx = await resolveTenantContext(typedEnv, "usr_admin_1", "org_d1_test");
    const memberCtx = await resolveTenantContext(typedEnv, "usr_member_1", "org_d1_test");
    expect("error" in adminCtx).toBe(false);
    expect("error" in memberCtx).toBe(false);
    if ("error" in adminCtx || "error" in memberCtx) return;

    const adminHandler = createMcpHandler(() => createServer(typedEnv, adminCtx), {
      route: "/mcp",
      allowedOriginHostnames: "*",
    });
    const memberHandler = createMcpHandler(() => createServer(typedEnv, memberCtx), {
      route: "/mcp",
      allowedOriginHostnames: "*",
    });

    const memberRes = await callHandler<{
      result: { isError?: boolean; content: Array<{ text: string }> };
    }>(memberHandler, typedEnv, {
      jsonrpc: "2.0",
      id: 20,
      method: "tools/call",
      params: { name: "list_company_members", arguments: {} },
    });
    expect(memberRes.status).toBe(200);
    expect(memberRes.payload.result.isError).toBe(true);
    expect(memberRes.payload.result.content[0].text).toContain("Forbidden (403)");

    const adminRes = await callHandler<{
      result: { isError?: boolean; structuredContent: { orgId: string; total: number } };
    }>(adminHandler, typedEnv, {
      jsonrpc: "2.0",
      id: 21,
      method: "tools/call",
      params: { name: "list_company_members", arguments: {} },
    });
    expect(adminRes.status).toBe(200);
    expect(adminRes.payload.result.isError).toBeUndefined();
    expect(adminRes.payload.result.structuredContent.orgId).toBe("org_d1_test");
    expect(adminRes.payload.result.structuredContent.total).toBe(2);

    // Demote admin in D1 and confirm resolveTenantContext picks up the new role immediately
    await typedEnv.DB.prepare("UPDATE member SET role = 'member' WHERE id = 'mem_a1'").run();
    const demotedCtx = await resolveTenantContext(typedEnv, "usr_admin_1", "org_d1_test");
    expect("error" in demotedCtx).toBe(false);
    if (!("error" in demotedCtx)) {
      expect(demotedCtx.role).toBe("member");
    }

    // Remove member in D1 and confirm resolveTenantContext denies access
    await typedEnv.DB.prepare("DELETE FROM member WHERE id = 'mem_m1'").run();
    const removedCtx = await resolveTenantContext(typedEnv, "usr_member_1", "org_d1_test");
    expect("error" in removedCtx).toBe(true);
  });

  it("CIMD fetcher blocks non-HTTPS, private hosts, and 301/302/303/307/308 redirects while passing 304", async () => {
    await expect(
      fetchClientMetadataResource("http://claude.ai/client.json")
    ).rejects.toThrow("must use HTTPS");

    await expect(
      fetchClientMetadataResource("https://localhost/client.json")
    ).rejects.toThrow("not public-routable");

    await expect(
      fetchClientMetadataResource("https://192.168.1.10/client.json")
    ).rejects.toThrow("not public-routable");

    const fetchSpy = vi.spyOn(globalThis, "fetch");
    try {
      for (const status of [301, 302, 303, 307, 308]) {
        fetchSpy.mockResolvedValueOnce(
          new Response(null, { status, headers: { Location: "https://evil.test" } })
        );
        await expect(
          fetchClientMetadataResource("https://claude.ai/oauth/mcp-oauth-client-metadata")
        ).rejects.toThrow(`refused HTTP redirect (${status})`);
      }

      fetchSpy.mockResolvedValueOnce(new Response(null, { status: 304 }));
      const notModified = await fetchClientMetadataResource(
        "https://claude.ai/oauth/mcp-oauth-client-metadata"
      );
      expect(notModified.status).toBe(304);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("wires @better-auth/sso endpoints and enforces verified domains before SSO redirect", async () => {
    const typedEnv = env as Env;
    const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
    const now = new Date().toISOString();

    // /login includes the optional Company SSO form
    const loginRes = await worker.fetch(new Request("http://localhost/login"), typedEnv, ctx);
    expect(loginRes.status).toBe(200);
    const loginHtml = await loginRes.text();
    expect(loginHtml).toContain("/api/auth/sign-in/sso");

    // Unauthenticated provider listing is rejected
    const providersRes = await worker.fetch(
      new Request("http://localhost/api/auth/sso/providers"),
      typedEnv,
      ctx
    );
    expect(providersRes.status).toBe(401);

    // Seed an organization and an UNVERIFIED SSO provider for acme-unverified.test
    await typedEnv.DB.batch([
      typedEnv.DB.prepare(
        "INSERT INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)"
      ).bind("org_sso_test", "Acme Enterprise", "acme-enterprise", now),
      typedEnv.DB.prepare(
        "INSERT INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)"
      ).bind("usr_sso_owner", "Acme Owner", "owner@acme.test", now, now),
      typedEnv.DB.prepare(
        "INSERT INTO ssoProvider (id, issuer, oidcConfig, userId, providerId, organizationId, domain, domainVerified) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
      ).bind(
        "sso_unverified",
        "https://idp.acme.test",
        JSON.stringify({
          issuer: "https://idp.acme.test",
          clientId: "acme-client",
          clientSecret: "acme-secret",
          authorizationEndpoint: "https://idp.acme.test/authorize",
          tokenEndpoint: "https://idp.acme.test/token",
          jwksEndpoint: "https://idp.acme.test/jwks",
          pkce: true,
        }),
        "usr_sso_owner",
        "acme-unverified",
        "org_sso_test",
        "acme-unverified.test",
        0
      ),
    ]);

    const blockedSignIn = await worker.fetch(
      new Request("http://localhost/api/auth/sign-in/sso", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          domain: "acme-unverified.test",
          callbackURL: "/health",
        }),
      }),
      typedEnv,
      ctx
    );
    expect(blockedSignIn.status).toBe(401);

    // Mark domainVerified = 1 and verify Better Auth initiates the IdP redirect URL
    await typedEnv.DB.prepare(
      "UPDATE ssoProvider SET domainVerified = 1 WHERE id = 'sso_unverified'"
    ).run();

    const okSignIn = await worker.fetch(
      new Request("http://localhost/api/auth/sign-in/sso", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          domain: "acme-unverified.test",
          callbackURL: "/health",
        }),
      }),
      typedEnv,
      ctx
    );
    expect(okSignIn.status).toBe(200);
    const ssoBody = (await okSignIn.json()) as { url?: string; redirect?: boolean };
    expect(ssoBody.redirect).toBe(true);
    expect(ssoBody.url).toContain("https://idp.acme.test/authorize");
    expect(ssoBody.url).toContain("client_id=acme-client");
  });
});
