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
  // Streamable HTTP may answer as SSE (`data: {...}`) or plain JSON
  const jsonLine = text
    .split(/\r?\n/)
    .find((line) => line.startsWith("data:"))
    ?.slice("data:".length)
    .trim();
  const payload = JSON.parse(jsonLine || text) as T;
  return { status: res.status, payload };
}

describe("Step 01 Hello World MCP Server (workerd)", () => {
  it("returns healthy status on /health", async () => {
    const res = await SELF.fetch("http://localhost/health");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string; name: string; mcpEndpoint: string };
    expect(body).toEqual({
      status: "healthy",
      name: "learn-mcp-step-01",
      mcpEndpoint: "/mcp",
    });
  });

  it("lists greet and get_time tools via Streamable HTTP /mcp", async () => {
    const { status, payload } = await callMcp<{
      result: { tools: Array<{ name: string }> };
    }>({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
    });

    expect(status).toBe(200);
    const names = payload.result.tools.map((t) => t.name).sort();
    expect(names).toEqual(["get_time", "greet"]);
  });

  it("isolates 20 concurrent greet requests without cross-request bleed", async () => {
    const names = Array.from({ length: 20 }, (_, i) => `Learner_${i + 1}`);
    const responses = await Promise.all(
      names.map((name, idx) =>
        callMcp<{
          id: number;
          result: {
            content: Array<{ text: string }>;
            structuredContent?: { name: string; greeting: string };
          };
        }>({
          jsonrpc: "2.0",
          id: idx + 10,
          method: "tools/call",
          params: {
            name: "greet",
            arguments: { name },
          },
        })
      )
    );

    responses.forEach(({ status, payload }, idx) => {
      const expectedName = names[idx];
      expect(status).toBe(200);
      expect(payload.id).toBe(idx + 10);
      expect(payload.result.content[0].text).toContain(expectedName);
      expect(payload.result.structuredContent?.name).toBe(expectedName);
    });
  });

  it("formats valid timezones and returns recoverable isError for invalid timezones", async () => {
    const valid = await callMcp<{
      result: { isError?: boolean; content: Array<{ text: string }> };
    }>({
      jsonrpc: "2.0",
      id: 100,
      method: "tools/call",
      params: {
        name: "get_time",
        arguments: { timezone: "Asia/Karachi" },
      },
    });
    expect(valid.status).toBe(200);
    expect(valid.payload.result.isError).toBeUndefined();
    expect(valid.payload.result.content[0].text).toContain("Asia/Karachi");

    const invalid = await callMcp<{
      result: { isError?: boolean; content: Array<{ text: string }> };
    }>({
      jsonrpc: "2.0",
      id: 101,
      method: "tools/call",
      params: {
        name: "get_time",
        arguments: { timezone: "Mars/Olympus_Mons" },
      },
    });
    expect(invalid.status).toBe(200);
    expect(invalid.payload.result.isError).toBe(true);
    expect(invalid.payload.result.content[0].text).toContain("Invalid IANA timezone");
  });
});
