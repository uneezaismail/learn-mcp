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
  runBusinessQuestion,
  runDesignComparison,
  withNeonRunner,
  type SqlRunner,
} from "./db";

export interface Env extends AuthEnv {
  DB: D1Database;
  DATABASE_URL: string;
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
 * Registers the 3 read-only Neon Postgres sales and schema tools for one request context.
 * All queries are fixed, parameterized, and scoped to the caller's verified orgId.
 */
function registerSalesTools(server: McpServer, getContext: () => RequestContext): void {
  const runInNeon = async <T>(
    ctx: RequestContext,
    fn: (runSql: SqlRunner) => Promise<T>
  ): Promise<T> => {
    if (ctx.sqlRunnerOverride) {
      return fn(ctx.sqlRunnerOverride);
    }
    if (!ctx.env.DATABASE_URL) {
      throw new Error("DATABASE_URL secret is not configured.");
    }
    return withNeonRunner(ctx.env.DATABASE_URL, fn);
  };

  server.registerTool(
    "describe_schema",
    {
      description:
        "Describes the Neon Postgres sales database tables, columns, primary keys, and foreign keys across staging (flat) and public (normalized 3NF) schemas. Use this first when asked to explain the database design or normalization.",
      inputSchema: z.object({
        schemaFilter: z
          .enum(["all", "public", "staging"])
          .default("all")
          .describe("Filter tables by schema: 'public' (3NF), 'staging' (flat/1NF/2NF), or 'all'"),
      }),
      annotations: {
        readOnlyHint: true,
      },
    },
    async ({ schemaFilter }) => {
      try {
        const ctx = getContext();
        const { columns, constraints } = await runInNeon(ctx, async (runSql) => {
          const schemaClause =
            schemaFilter === "all"
              ? "table_schema IN ('public', 'staging')"
              : "table_schema = $1";
          const params = schemaFilter === "all" ? [] : [schemaFilter];

          const cols = await runSql(
            `SELECT table_schema,
                    table_name,
                    column_name,
                    data_type,
                    is_nullable
             FROM information_schema.columns
             WHERE ${schemaClause}
               AND table_name != 'schema_migrations'
             ORDER BY table_schema, table_name, ordinal_position`,
            params
          );

          const cons = await runSql(
            `SELECT tc.table_schema,
                    tc.table_name,
                    tc.constraint_type,
                    tc.constraint_name,
                    STRING_AGG(kcu.column_name, ', ' ORDER BY kcu.ordinal_position) AS columns
             FROM information_schema.table_constraints tc
             JOIN information_schema.key_column_usage kcu
               ON tc.constraint_name = kcu.constraint_name
              AND tc.table_schema = kcu.table_schema
             WHERE tc.${schemaClause}
               AND tc.constraint_type IN ('PRIMARY KEY', 'FOREIGN KEY', 'UNIQUE')
               AND tc.table_name != 'schema_migrations'
             GROUP BY tc.table_schema, tc.table_name, tc.constraint_type, tc.constraint_name
             ORDER BY tc.table_schema, tc.table_name, tc.constraint_type`,
            params
          );

          return { columns: cols, constraints: cons };
        });

        const tableNames = Array.from(
          new Set(columns.map((c) => `${c.table_schema}.${c.table_name}`))
        );

        const summary =
          `Found ${tableNames.length} table(s) (${schemaFilter}): ${tableNames.join(", ")}.\n` +
          `Normalized 3NF tables in 'public' include org_id in every primary key and foreign key for tenant isolation. ` +
          `order_items.unit_price is kept deliberately as a historical copy at time of sale.`;

        return {
          content: [{ type: "text" as const, text: summary }],
          structuredContent: {
            schemaFilter,
            tables: tableNames,
            columns,
            constraints,
          },
        };
      } catch (err) {
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text: `Error describing schema: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
        };
      }
    }
  );

  server.registerTool(
    "answer_business_question",
    {
      description:
        "Answers one of ten fixed, parameterized business questions from the normalized 3NF sales tables for the signed-in user's company. Never accepts arbitrary SQL.",
      inputSchema: z.object({
        question: z
          .enum(BUSINESS_QUESTIONS)
          .describe(
            "Named business question to run: " +
              BUSINESS_QUESTIONS.map((q) => `${q} (${QUESTION_DESCRIPTIONS[q]})`).join("; ")
          ),
      }),
      annotations: {
        readOnlyHint: true,
      },
    },
    async ({ question }) => {
      try {
        const ctx = getContext();
        const rows = await runInNeon(ctx, (runSql) =>
          runBusinessQuestion(runSql, ctx.authCtx.orgId, question)
        );

        const summary =
          rows.length === 0
            ? `No sales rows found for company '${ctx.authCtx.orgId}' on question '${question}'.`
            : `Question '${question}' (${QUESTION_DESCRIPTIONS[question]}) returned ${rows.length} row(s) for company '${ctx.authCtx.orgId}':\n` +
              JSON.stringify(rows, null, 2);

        return {
          content: [{ type: "text" as const, text: summary }],
          structuredContent: {
            orgId: ctx.authCtx.orgId,
            question,
            description: QUESTION_DESCRIPTIONS[question],
            rowCount: rows.length,
            rows,
          },
        };
      } catch (err) {
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text: `Error running business question '${question}': ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
        };
      }
    }
  );

  server.registerTool(
    "compare_designs",
    {
      description:
        "Compares the messy staging.flat_sales spreadsheet against the normalized 3NF tables for the caller's company, showing update, 1NF, and aggregation anomalies (e.g. why a customer had two different cities).",
      inputSchema: z.object({
        comparison: z
          .enum(DESIGN_COMPARISONS)
          .describe(
            "Anomaly comparison to run: 'customer_cities' (update anomaly), 'revenue_totals' (aggregation distortion), or 'multi_product_rows' (1NF violation)"
          ),
      }),
      annotations: {
        readOnlyHint: true,
      },
    },
    async ({ comparison }) => {
      try {
        const ctx = getContext();
        const result = await runInNeon(ctx, (runSql) =>
          runDesignComparison(runSql, ctx.authCtx.orgId, comparison)
        );

        const summary =
          `Design Comparison ('${comparison}') for company '${ctx.authCtx.orgId}':\n` +
          `${result.explanation}\n\n` +
          `Flat table rows: ${result.flatResult.length} | Normalized rows: ${result.normalizedResult.length}`;

        return {
          content: [{ type: "text" as const, text: summary }],
          structuredContent: {
            orgId: ctx.authCtx.orgId,
            ...result,
          },
        };
      } catch (err) {
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text: `Error comparing designs: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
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
      name: "learn-mcp-step-05",
      version: "1.0.0",
    },
    {
      instructions:
        "Stockroom Sales Analytics MCP server backed by Neon Postgres (3NF). All queries are fixed, parameterized, and scoped to the signed-in user's company.",
    }
  );

  const resolveContext = (): RequestContext => {
    if (env && authCtx) {
      return { env, authCtx, sqlRunnerOverride };
    }
    return getRequestContext();
  };

  registerSalesTools(server, resolveContext);
  return server;
}

// Single module-level handler per Cloudflare Workers best practices;
// request-specific env and authCtx flow through AsyncLocalStorage.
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
            name: "learn-mcp-step-05",
            mcpEndpoint: "/mcp",
            auth: "Better Auth (OAuth 2.1 + CIMD + DCR + Organization + Enterprise SSO) on D1",
            businessDb: "Neon Postgres (3NF via node-postgres)",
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
