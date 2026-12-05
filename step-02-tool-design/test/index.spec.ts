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
    headers["Mcp-Name"] = body.params.name;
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

describe("Step 02 Notes MCP Server (workerd + Workers KV)", () => {
  it("returns healthy status on /health", async () => {
    const res = await SELF.fetch("http://localhost/health");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      status: string;
      name: string;
      mcpEndpoint: string;
      store: string;
    };
    expect(body).toEqual({
      status: "healthy",
      name: "learn-mcp-step-02",
      mcpEndpoint: "/mcp",
      store: "Workers KV (NOTES)",
    });
  });

  it("lists all four notes tools with expected safety annotations", async () => {
    const { status, payload } = await callMcp<{
      result: {
        tools: Array<{
          name: string;
          annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
        }>;
      };
    }>({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
    });

    expect(status).toBe(200);
    const byName = new Map(payload.result.tools.map((t) => [t.name, t]));
    expect(Array.from(byName.keys()).sort()).toEqual([
      "create_note",
      "delete_note",
      "get_note",
      "list_notes",
    ]);

    expect(byName.get("list_notes")?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get("get_note")?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get("create_note")?.annotations?.readOnlyHint).toBe(false);
    expect(byName.get("create_note")?.annotations?.destructiveHint).toBe(false);
    expect(byName.get("delete_note")?.annotations?.readOnlyHint).toBe(false);
    expect(byName.get("delete_note")?.annotations?.destructiveHint).toBe(true);
  });

  it("creates, reads, lists, and deletes a note in Workers KV with recoverable errors", async () => {
    const created = await callMcp<{
      result: {
        content: Array<{ text: string }>;
        structuredContent: { id: string; title: string; content: string };
      };
    }>({
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: {
        name: "create_note",
        arguments: {
          title: "Karachi Foods follow-up",
          content: "Called Ali, wants updated price list on Friday.",
        },
      },
    });
    expect(created.status).toBe(200);
    const noteId = created.payload.result.structuredContent.id;
    expect(noteId).toMatch(/^note_/);
    expect(created.payload.result.structuredContent.title).toBe("Karachi Foods follow-up");

    const fetched = await callMcp<{
      result: {
        content: Array<{ text: string }>;
        structuredContent: { id: string; title: string; content: string };
      };
    }>({
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: {
        name: "get_note",
        arguments: { id: noteId },
      },
    });
    expect(fetched.status).toBe(200);
    expect(fetched.payload.result.structuredContent.content).toContain("price list on Friday");

    const listed = await callMcp<{
      result: {
        structuredContent: { total: number; notes: Array<{ id: string; title: string }> };
      };
    }>({
      jsonrpc: "2.0",
      id: 12,
      method: "tools/call",
      params: {
        name: "list_notes",
        arguments: { limit: 10 },
      },
    });
    expect(listed.status).toBe(200);
    expect(listed.payload.result.structuredContent.notes.some((n) => n.id === noteId)).toBe(true);

    const deleted = await callMcp<{
      result: { structuredContent: { deleted: boolean; id: string } };
    }>({
      jsonrpc: "2.0",
      id: 13,
      method: "tools/call",
      params: {
        name: "delete_note",
        arguments: { id: noteId },
      },
    });
    expect(deleted.status).toBe(200);
    expect(deleted.payload.result.structuredContent).toEqual({ deleted: true, id: noteId });

    const missing = await callMcp<{
      result: { isError?: boolean; content: Array<{ text: string }> };
    }>({
      jsonrpc: "2.0",
      id: 14,
      method: "tools/call",
      params: {
        name: "get_note",
        arguments: { id: noteId },
      },
    });
    expect(missing.status).toBe(200);
    expect(missing.payload.result.isError).toBe(true);
    expect(missing.payload.result.content[0].text).toContain("list_notes");
  });

  it("handles 20 concurrent create_note calls via KV without mixing data", async () => {
    const titles = Array.from({ length: 20 }, (_, i) => `Concurrent Note ${i + 1}`);
    const responses = await Promise.all(
      titles.map((title, idx) =>
        callMcp<{
          id: number;
          result: { structuredContent: { id: string; title: string } };
        }>({
          jsonrpc: "2.0",
          id: 100 + idx,
          method: "tools/call",
          params: {
            name: "create_note",
            arguments: { title, content: `Body for ${title}` },
          },
        })
      )
    );

    const createdIds = new Set<string>();
    responses.forEach(({ status, payload }, idx) => {
      expect(status).toBe(200);
      expect(payload.id).toBe(100 + idx);
      expect(payload.result.structuredContent.title).toBe(titles[idx]);
      createdIds.add(payload.result.structuredContent.id);
    });
    expect(createdIds.size).toBe(20);
  });
});
