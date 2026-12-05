import "./zod-init";
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

export interface Env {}

/**
 * Per-request factory creating a fresh stateless McpServer instance.
 * Never store request or user state at module level so concurrent calls stay isolated.
 */
export function createServer(): McpServer {
  const server = new McpServer(
    {
      name: "learn-mcp-step-01",
      version: "1.0.0",
    },
    {
      instructions:
        "Minimal remote MCP server on Cloudflare Workers over Streamable HTTP with `greet` and `get_time` tools.",
    }
  );

  server.registerTool(
    "greet",
    {
      description:
        "Returns a friendly personalized greeting for the provided person's name. Call this when the user asks to greet or say hello to someone.",
      inputSchema: z.object({
        name: z
          .string()
          .min(1)
          .max(100)
          .describe("The name of the person to greet."),
      }),
      outputSchema: z.object({
        name: z.string(),
        greeting: z.string(),
      }),
      annotations: {
        readOnlyHint: true,
      },
    },
    async ({ name }) => {
      const cleanName = name.trim();
      const greeting = `Hello, ${cleanName}! Welcome to learn-mcp.`;
      return {
        content: [{ type: "text", text: greeting }],
        structuredContent: { name: cleanName, greeting },
      };
    }
  );

  server.registerTool(
    "get_time",
    {
      description:
        "Returns the current date and time formatted for a specified IANA timezone (defaults to UTC). Call this when the user asks for the time in a city or timezone.",
      inputSchema: z.object({
        timezone: z
          .string()
          .optional()
          .describe("Optional IANA timezone name (e.g. 'UTC', 'Asia/Karachi', 'America/New_York')."),
      }),
      annotations: {
        readOnlyHint: true,
      },
    },
    async ({ timezone }) => {
      const tz = timezone?.trim() || "UTC";
      try {
        const now = new Date();
        const formatted = new Intl.DateTimeFormat("en-US", {
          timeZone: tz,
          dateStyle: "full",
          timeStyle: "long",
        }).format(now);
        const iso = now.toISOString();

        return {
          content: [
            {
              type: "text",
              text: `Current time (${tz}): ${formatted} (ISO: ${iso})`,
            },
          ],
          structuredContent: {
            timezone: tz,
            formatted,
            iso,
          },
        };
      } catch {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Invalid IANA timezone '${tz}'. Pass a valid timezone such as 'UTC', 'Asia/Karachi', or 'America/New_York'.`,
            },
          ],
        };
      }
    }
  );

  return server;
}

// Create the stateless Streamable HTTP handler once at module level.
// It invokes `() => createServer()` cleanly for every incoming MCP request.
const mcpHandler = createMcpHandler(() => createServer(), {
  route: "/mcp",
  allowedOriginHostnames: "*",
});

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Accept, Mcp-Protocol-Version",
};

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    if (url.pathname === "/mcp" || url.pathname === "/mcp/") {
      const normalizedReq =
        url.pathname === "/mcp/"
          ? new Request(request.url.replace(/\/mcp\/(?=\?|$)/, "/mcp"), request)
          : request;
      return mcpHandler(normalizedReq, env, ctx);
    }

    if (url.pathname === "/" || url.pathname === "/health") {
      return new Response(
        JSON.stringify({
          status: "healthy",
          name: "learn-mcp-step-01",
          mcpEndpoint: "/mcp",
        }),
        {
          headers: {
            "Content-Type": "application/json",
            ...CORS_HEADERS,
          },
        }
      );
    }

    return new Response("Not Found. Streamable HTTP endpoint is at /mcp", {
      status: 404,
      headers: CORS_HEADERS,
    });
  },
};
