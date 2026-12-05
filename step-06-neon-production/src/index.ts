import "./zod-init";
import { AsyncLocalStorage } from "node:async_hooks";
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { requireMcpAuth } from "@better-auth/mcp";
import * as z from "zod/v4";
import { createAuth, resolveTenantContext, type AuthContext, type AuthEnv } from "./auth";
import { renderConsentPage, renderLoginPage } from "./auth-pages";
import {
  BUSINESS_QUESTIONS,
  DESIGN_COMPARISONS,
  QUESTION_DESCRIPTIONS,
  createOrder,
  forTenant,
  listOrders,
  runBusinessQuestion,
  runDesignComparison,
  type SqlRunner,
} from "./db";

export interface Env extends AuthEnv {
  DB: D1Database;
  HYPERDRIVE?: Hyperdrive;
  DATABASE_URL?: string;
  BETTER_AUTH_SECRET: string;
  BETTER_AUTH_URL?: string;
}

interface RequestContext {
  env: Partial<Env>;
  authCtx: AuthContext;
  sqlRunnerOverride?: SqlRunner;
}

const requestContextStorage = new AsyncLocalStorage<RequestContext>();

function getRequestContext(): RequestContext {
  const ctx = requestContextStorage.getStore();
  if (!ctx) {
    throw new Error("Request context missing for authenticated MCP call.");
  }
  return ctx;
}

/**
 * Registers the production Neon + Hyperdrive + RLS sales tools for one tenant context.
 * Every database tool runs inside `forTenant(...)`, setting `app.tenant_id` for that transaction only.
 */
function registerProductionSalesTools(
  server: McpServer,
  getContext: () => RequestContext
): void {
  const runInTenant = async <T>(fn: (tx: SqlRunner, authCtx: AuthContext) => Promise<T>) => {
    const ctx = getContext();
    return forTenant(
      ctx.env,
      ctx.authCtx.orgId,
      (tx) => fn(tx, ctx.authCtx),
      ctx.sqlRunnerOverride
    );
  };

  // 1. list_orders (filters + keyset cursor pagination)
  server.registerTool(
    "list_orders",
    {
      description:
        "Lists orders for your company with optional filters (customerId, productId, status, dateFrom, dateTo) and cursor pagination. Always use cursor pagination instead of requesting whole tables.",
      inputSchema: z.object({
        customerId: z.string().min(1).max(100).optional().describe("Filter by exact customer ID (e.g. 'cust_kf')"),
        productId: z.string().min(1).max(100).optional().describe("Filter to orders containing this product ID (e.g. 'prod_rice')"),
        status: z.enum(["pending", "completed", "cancelled"]).optional().describe("Filter by order status"),
        dateFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("Start date inclusive (YYYY-MM-DD)"),
        dateTo: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("End date inclusive (YYYY-MM-DD)"),
        cursor: z.string().min(1).max(150).optional().describe("Pagination cursor returned by previous list_orders call ('YYYY-MM-DD|order_id')"),
        limit: z.number().int().min(1).max(50).default(5).describe("Page size between 1 and 50 (default 5)"),
      }),
      annotations: {
        readOnlyHint: true,
      },
    },
    async (args) => {
      try {
        let orgId = "";
        const result = await runInTenant((tx, authCtx) => {
          orgId = authCtx.orgId;
          return listOrders(tx, authCtx.orgId, args);
        });
        const lines = result.orders.map(
          (o) =>
            `- ${o.order_id} | ${o.order_date} | ${o.customer_name} (${o.customer_id}) | ${o.status} | ${o.item_count} item(s) | total: ${o.order_total}`
        );
        const summary =
          result.orders.length === 0
            ? "No matching orders found."
            : `Returned ${result.orders.length} order(s):\n${lines.join("\n")}` +
              (result.hasMore
                ? `\n\nMore orders available. nextCursor: ${result.nextCursor}`
                : "\n\n(End of list)");

        return {
          content: [{ type: "text" as const, text: summary }],
          structuredContent: {
            orgId,
            ...result,
          },
        };
      } catch (err) {
        const message =
          err instanceof Error && err.message.startsWith("Invalid cursor")
            ? err.message
            : "Could not list orders.";
        return {
          isError: true,
          content: [{ type: "text" as const, text: message }],
        };
      }
    }
  );

  // 2. get_sales_summary
  server.registerTool(
    "get_sales_summary",
    {
      description:
        "Returns compact sales totals grouped by 'month', 'product', or 'customer' for your company, fitting comfortably inside model context.",
      inputSchema: z.object({
        groupBy: z
          .enum(["month", "product", "customer"])
          .describe("Grouping dimension: 'month', 'product', or 'customer'"),
      }),
      annotations: {
        readOnlyHint: true,
      },
    },
    async ({ groupBy }) => {
      const questionMap = {
        month: "monthly_revenue",
        product: "top_products",
        customer: "best_customers",
      } as const;
      const question = questionMap[groupBy];

      try {
        let orgId = "";
        const rows = await runInTenant((tx, authCtx) => {
          orgId = authCtx.orgId;
          return runBusinessQuestion(tx, authCtx.orgId, question);
        });
        return {
          content: [
            {
              type: "text" as const,
              text: `Sales summary grouped by ${groupBy} (${rows.length} row(s)):\n${JSON.stringify(rows, null, 2)}`,
            },
          ],
          structuredContent: {
            orgId,
            groupBy,
            rowCount: rows.length,
            rows,
          },
        };
      } catch {
        return {
          isError: true,
          content: [{ type: "text" as const, text: "Could not compute sales summary." }],
        };
      }
    }
  );

  // 3. create_order (validated, transactional write)
  server.registerTool(
    "create_order",
    {
      description:
        "Creates a new order and its line items in a single database transaction for your company, copying each product's current catalog_price into order_items.unit_price.",
      inputSchema: z.object({
        customerId: z.string().min(1).max(100).describe("Existing customer ID in your company (e.g. 'cust_kf')"),
        orderDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("Optional order date (YYYY-MM-DD, defaults to today)"),
        items: z
          .array(
            z.object({
              productId: z.string().min(1).max(100).describe("Existing product ID (e.g. 'prod_rice')"),
              quantity: z.number().int().min(1).max(10000).describe("Positive integer quantity"),
            })
          )
          .min(1)
          .max(50)
          .describe("At least one line item to order"),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
      },
    },
    async (args) => {
      try {
        let orgId = "";
        const created = await runInTenant((tx, authCtx) => {
          orgId = authCtx.orgId;
          return createOrder(tx, authCtx.orgId, args);
        });
        return {
          content: [
            {
              type: "text" as const,
              text: `Order '${created.orderId}' created for ${created.customerName} (${created.itemCount} item(s), total: ${created.orderTotal}).`,
            },
          ],
          structuredContent: {
            orgId,
            ...created,
          },
        };
      } catch (err) {
        const msg =
          err instanceof Error && err.message.startsWith("Not found:")
            ? err.message
            : "Order creation failed due to validation or constraint checks.";
        return {
          isError: true,
          content: [{ type: "text" as const, text: msg }],
        };
      }
    }
  );

  // 4. describe_schema
  server.registerTool(
    "describe_schema",
    {
      description:
        "Describes the Neon Postgres sales tables, columns, keys, and RLS policies.",
      inputSchema: z.object({
        schemaFilter: z.enum(["all", "public", "staging"]).default("public"),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ schemaFilter }) => {
      try {
        const columns = await runInTenant(async (tx) => {
          const schemaClause =
            schemaFilter === "all"
              ? "table_schema IN ('public', 'staging')"
              : "table_schema = $1";
          const params = schemaFilter === "all" ? [] : [schemaFilter];
          return tx(
            `SELECT table_schema, table_name, column_name, data_type, is_nullable
             FROM information_schema.columns
             WHERE ${schemaClause} AND table_name != 'schema_migrations'
             ORDER BY table_schema, table_name, ordinal_position`,
            params
          );
        });

        const tables = Array.from(new Set(columns.map((c) => `${c.table_schema}.${c.table_name}`)));
        return {
          content: [
            {
              type: "text" as const,
              text: `Tables (${schemaFilter}): ${tables.join(", ")}. All business tables enforce forced RLS bound to app.tenant_id.`,
            },
          ],
          structuredContent: { schemaFilter, tables, columns },
        };
      } catch {
        return {
          isError: true,
          content: [{ type: "text" as const, text: "Error describing schema." }],
        };
      }
    }
  );

  // 5. answer_business_question
  server.registerTool(
    "answer_business_question",
    {
      description:
        "Answers one of ten fixed, parameterized business questions for your company inside an RLS-scoped transaction.",
      inputSchema: z.object({
        question: z.enum(BUSINESS_QUESTIONS),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ question }) => {
      try {
        let orgId = "";
        const rows = await runInTenant((tx, authCtx) => {
          orgId = authCtx.orgId;
          return runBusinessQuestion(tx, authCtx.orgId, question);
        });
        return {
          content: [
            {
              type: "text" as const,
              text: `Question '${question}' (${QUESTION_DESCRIPTIONS[question]}):\n${JSON.stringify(rows, null, 2)}`,
            },
          ],
          structuredContent: { orgId, question, rowCount: rows.length, rows },
        };
      } catch {
        return {
          isError: true,
          content: [{ type: "text" as const, text: "Error running business question." }],
        };
      }
    }
  );

  // 6. compare_designs
  server.registerTool(
    "compare_designs",
    {
      description: "Compares staging.flat_sales against normalized 3NF tables under RLS.",
      inputSchema: z.object({
        comparison: z.enum(DESIGN_COMPARISONS),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ comparison }) => {
      try {
        let orgId = "";
        const result = await runInTenant((tx, authCtx) => {
          orgId = authCtx.orgId;
          return runDesignComparison(tx, authCtx.orgId, comparison);
        });
        return {
          content: [{ type: "text" as const, text: result.explanation }],
          structuredContent: { orgId, ...result },
        };
      } catch {
        return {
          isError: true,
          content: [{ type: "text" as const, text: "Error comparing designs." }],
        };
      }
    }
  );
}

/**
 * Builds a configured McpServer bound to explicit env/authCtx/sqlRunnerOverride (for tests),
 * or reading per-request context from AsyncLocalStorage during Worker fetch calls.
 */
export function createServer(
  env?: Partial<Env>,
  authCtx?: AuthContext,
  sqlRunnerOverride?: SqlRunner
): McpServer {
  const server = new McpServer(
    {
      name: "learn-mcp-step-06",
      version: "1.0.0",
    },
    {
      instructions:
        "Production Stockroom Sales MCP server backed by Neon Postgres via Cloudflare Hyperdrive with forced Row-Level Security (RLS). Use list_orders to page through orders, get_sales_summary for aggregates, and create_order to record a new order.",
    }
  );

  const resolveContext = (): RequestContext => {
    if (env && authCtx) {
      return { env, authCtx, sqlRunnerOverride };
    }
    return getRequestContext();
  };

  registerProductionSalesTools(server, resolveContext);
  return server;
}

const mcpHandler = createMcpHandler(() => createServer(), {
  route: "/mcp",
  allowedOriginHostnames: "*",
});

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, Mcp-Protocol-Version, DPoP",
};

function withCors(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [k, v] of Object.entries(CORS_HEADERS)) {
    if (!headers.has(k)) {
      headers.set(k, v);
    }
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const baseURL = env.BETTER_AUTH_URL || url.origin;

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    if (url.pathname === "/login" && request.method === "GET") {
      return renderLoginPage(url.search);
    }
    if (url.pathname === "/consent" && request.method === "GET") {
      return renderConsentPage(url.searchParams);
    }

    const auth = createAuth(env, baseURL);

    if (url.pathname.startsWith("/api/auth") || url.pathname.startsWith("/.well-known/")) {
      const effectiveReq =
        url.pathname === "/.well-known/oauth-authorization-server"
          ? new Request(`${url.origin}/.well-known/oauth-authorization-server/api/auth`, request)
          : request;
      const authRes = await auth.handler(effectiveReq);
      return withCors(authRes);
    }

    if (url.pathname === "/mcp" || url.pathname === "/mcp/") {
      const protectedHandler = requireMcpAuth(
        auth,
        async (req, claims) => {
          const userId = claims.sub;
          if (!userId) {
            return withCors(
              new Response(
                JSON.stringify({
                  jsonrpc: "2.0",
                  error: { code: -32001, message: "Token missing 'sub' claim." },
                  id: null,
                }),
                { status: 401, headers: { "Content-Type": "application/json" } }
              )
            );
          }

          const orgIdFromToken = typeof claims.org_id === "string" ? claims.org_id : undefined;

          const tenantCtx = await resolveTenantContext(env, userId, orgIdFromToken);
          if ("error" in tenantCtx) {
            return withCors(
              new Response(
                JSON.stringify({
                  jsonrpc: "2.0",
                  error: { code: -32003, message: tenantCtx.error },
                  id: null,
                }),
                { status: tenantCtx.status, headers: { "Content-Type": "application/json" } }
              )
            );
          }

          const reqUrl = new URL(req.url);
          const normalizedReq =
            reqUrl.pathname === "/mcp/"
              ? new Request(req.url.replace(/\/mcp\/(?=\?|$)/, "/mcp"), req)
              : req;

          const mcpRes = await requestContextStorage.run(
            { env, authCtx: tenantCtx },
            () => mcpHandler(normalizedReq, env, ctx)
          );
          return withCors(mcpRes);
        },
        { resource: `${baseURL}/mcp` }
      );

      const res = await protectedHandler(request);
      return withCors(res);
    }

    if (url.pathname === "/" || url.pathname === "/health") {
      return withCors(
        new Response(
          JSON.stringify({
            status: "healthy",
            name: "learn-mcp-step-06",
            mcpEndpoint: "/mcp",
            auth: "Better Auth (OAuth 2.1 + CIMD + DCR + Organization + Enterprise SSO) on D1",
            businessDb: "Neon Postgres via Cloudflare Hyperdrive (Forced RLS, app_connector)",
          }),
          { headers: { "Content-Type": "application/json" } }
        )
      );
    }

    return withCors(
      new Response("Not Found. Streamable HTTP endpoint is at /mcp", { status: 404 })
    );
  },
};
