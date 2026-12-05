import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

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
  // Base64 sentinel is needed when parameter values contain characters such as ':' or '/'.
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

async function callMcp<T>(body: {
  jsonrpc: "2.0";
  id: number;
  method: string;
  params?: Record<string, unknown>;
}): Promise<{ status: number; payload: T }> {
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

  const res = await SELF.fetch("http://localhost/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify(payloadWithMeta),
  });
  const text = await res.text();
  const jsonLine = text
    .split(/\r?\n/)
    .find((line) => line.startsWith("data:"))
    ?.slice("data:".length)
    .trim();
  const payload = JSON.parse(jsonLine || text) as T;
  return { status: res.status, payload };
}

describe("Step 03 Resources & Prompts MCP Server (workerd + Workers KV)", () => {
  it("returns healthy status on /health with all three primitives", async () => {
    const res = await SELF.fetch("http://localhost/health");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      status: string;
      name: string;
      mcpEndpoint: string;
      store: string;
      primitives: string[];
    };
    expect(body).toEqual({
      status: "healthy",
      name: "learn-mcp-step-03",
      mcpEndpoint: "/mcp",
      store: "Workers KV (NOTES)",
      primitives: ["tools", "resources", "prompts"],
    });
  });

  it("discovers tools, resources (listChanged), and prompts capabilities", async () => {
    const { status, payload } = await callMcp<{
      result: {
        capabilities: {
          tools?: unknown;
          resources?: { listChanged?: boolean };
          prompts?: unknown;
        };
      };
    }>({
      jsonrpc: "2.0",
      id: 1,
      method: "server/discover",
    });

    expect(status).toBe(200);
    expect(payload.result.capabilities.tools).toBeDefined();
    expect(payload.result.capabilities.resources?.listChanged).toBe(true);
    expect(payload.result.capabilities.prompts).toBeDefined();
  });

  it("creates a note, lists note://{id} resources, reads it back, and returns an error after deletion", async () => {
    const created = await callMcp<{
      result: {
        structuredContent: { id: string; title: string };
      };
    }>({
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: {
        name: "create_note",
        arguments: {
          title: "Weekly Sales Sync",
          content: "Lahore Traders asked for updated wholesale pricing.",
        },
      },
    });
    expect(created.status).toBe(200);
    const noteId = created.payload.result.structuredContent.id;
    const noteUri = `note://${noteId}`;

    const templates = await callMcp<{
      result: { resourceTemplates: Array<{ uriTemplate: string; name: string }> };
    }>({
      jsonrpc: "2.0",
      id: 11,
      method: "resources/templates/list",
    });
    expect(templates.status).toBe(200);
    expect(templates.payload.result.resourceTemplates.some((t) => t.uriTemplate === "note://{id}")).toBe(true);

    const listed = await callMcp<{
      result: { resources: Array<{ uri: string; name: string; mimeType?: string }> };
    }>({
      jsonrpc: "2.0",
      id: 12,
      method: "resources/list",
    });
    expect(listed.status).toBe(200);
    const match = listed.payload.result.resources.find((r) => r.uri === noteUri);
    expect(match?.name).toBe("Weekly Sales Sync");
    expect(match?.mimeType).toBe("text/markdown");

    const read = await callMcp<{
      result: { contents: Array<{ uri: string; text: string; mimeType?: string }> };
    }>({
      jsonrpc: "2.0",
      id: 13,
      method: "resources/read",
      params: { uri: noteUri },
    });
    expect(read.status).toBe(200);
    expect(read.payload.result.contents[0].uri).toBe(noteUri);
    expect(read.payload.result.contents[0].text).toContain("Lahore Traders");

    const deleted = await callMcp<{
      result: { structuredContent: { deleted: boolean; id: string } };
    }>({
      jsonrpc: "2.0",
      id: 14,
      method: "tools/call",
      params: {
        name: "delete_note",
        arguments: { id: noteId },
      },
    });
    expect(deleted.status).toBe(200);
    expect(deleted.payload.result.structuredContent.deleted).toBe(true);

    const missingRead = await callMcp<{
      error?: { code: number; message: string };
    }>({
      jsonrpc: "2.0",
      id: 15,
      method: "resources/read",
      params: { uri: noteUri },
    });
    expect(missingRead.payload.error).toBeDefined();
  });

  it("lists and gets the summarize_notes prompt with and without tag", async () => {
    const listed = await callMcp<{
      result: { prompts: Array<{ name: string; arguments?: Array<{ name: string }> }> };
    }>({
      jsonrpc: "2.0",
      id: 20,
      method: "prompts/list",
    });
    expect(listed.status).toBe(200);
    expect(listed.payload.result.prompts.some((p) => p.name === "summarize_notes")).toBe(true);

    const defaultPrompt = await callMcp<{
      result: { messages: Array<{ role: string; content: { type: string; text: string } }> };
    }>({
      jsonrpc: "2.0",
      id: 21,
      method: "prompts/get",
      params: { name: "summarize_notes", arguments: {} },
    });
    expect(defaultPrompt.status).toBe(200);
    expect(defaultPrompt.payload.result.messages[0].content.text).toContain("list_notes");

    const taggedPrompt = await callMcp<{
      result: { messages: Array<{ role: string; content: { type: string; text: string } }> };
    }>({
      jsonrpc: "2.0",
      id: 22,
      method: "prompts/get",
      params: { name: "summarize_notes", arguments: { tag: "roadmap" } },
    });
    expect(taggedPrompt.status).toBe(200);
    expect(taggedPrompt.payload.result.messages[0].content.text).toContain("'roadmap'");
  });

  it("isolates 20 concurrent note creations in workerd without bleed", async () => {
    const titles = Array.from({ length: 20 }, (_, i) => `Step03 Concurrent ${i + 1}`);
    const responses = await Promise.all(
      titles.map((title, idx) =>
        callMcp<{
          id: number;
          result: { structuredContent: { id: string; title: string } };
        }>({
          jsonrpc: "2.0",
          id: 200 + idx,
          method: "tools/call",
          params: {
            name: "create_note",
            arguments: { title, content: `Content for ${title}` },
          },
        })
      )
    );

    const ids = new Set<string>();
    responses.forEach(({ status, payload }, idx) => {
      expect(status).toBe(200);
      expect(payload.id).toBe(200 + idx);
      expect(payload.result.structuredContent.title).toBe(titles[idx]);
      ids.add(payload.result.structuredContent.id);
    });
    expect(ids.size).toBe(20);
  });
});
