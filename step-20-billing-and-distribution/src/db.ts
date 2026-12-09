import { Client } from "pg";
import { traceSpan } from "./observability";
import {
  POLICY_SIMILARITY_THRESHOLD,
  PRODUCT_SIMILARITY_THRESHOLD,
  formatPgVector,
  type EmbeddingEnv,
  embedTexts,
} from "./embeddings";
import { PRODUCT_CATALOG_SEED, type SeedPolicyDoc } from "./policies-data";
import {
  getTenantDbConfig,
  tenantKey,
  type TenantContext,
  type TenantTier,
} from "./tenant";

export type SqlRunner = (query: string, params?: unknown[]) => Promise<Record<string, unknown>[]>;

export interface DbEnv {
  HYPERDRIVE?: Hyperdrive;
  HYPERDRIVE_ENTERPRISE?: Hyperdrive;
  DATABASE_URL?: string;
  ENTERPRISE_DATABASE_URL?: string;
  TENANT_KV?: KVNamespace;
}

/**
 * Verifies that a business SQL query explicitly filters by org_id (defense in depth alongside RLS).
 */
export function assertQueryIncludesOrgFilter(query: string, label: string): void {
  const normalized = query.toLowerCase();
  const hasOrgPredicate = /\borg_id\s*=/.test(normalized) || /\(\s*org_id\s*,/.test(normalized);
  if (!hasOrgPredicate) {
    throw new Error(`Query check failed (${label}): SQL query must explicitly scope by org_id.`);
  }
}

/**
 * Runs a callback inside a single Postgres transaction with `app.tenant_id`
 * scoped strictly to that transaction (`set_config('app.tenant_id', $1, true)`).
 * Routes transparently via `getTenantDbConfig` to the shared or enterprise Hyperdrive config
 * using `node-postgres` (`pg.Client`) with an attached `error` listener.
 */
export async function forTenant<T>(
  env: DbEnv,
  tenantOrOrgId: string | Pick<TenantContext, "orgId" | "tier">,
  fn: (runSql: SqlRunner) => Promise<T>,
  runnerOverride?: SqlRunner
): Promise<T> {
  const orgId = typeof tenantOrOrgId === "string" ? tenantOrOrgId : tenantOrOrgId.orgId;
  const tier: TenantTier = typeof tenantOrOrgId === "string" ? "shared" : tenantOrOrgId.tier;

  return traceSpan(
    "neon.forTenant",
    {
      "tenant.org_id": orgId,
      "tenant.tier": tier,
      "db.mode": runnerOverride ? "override" : "hyperdrive",
    },
    async () => {
      if (runnerOverride) {
        await runnerOverride("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
        return fn(runnerOverride);
      }

      const dbConfig = getTenantDbConfig(env, tier);
      const connectionString = dbConfig.hyperdrive?.connectionString ?? dbConfig.databaseUrl;
      if (!connectionString) {
        throw new Error("Neither HYPERDRIVE binding nor DATABASE_URL secret is configured.");
      }

      const client = new Client({ connectionString });
      client.on("error", (err) => {
        console.error("Postgres client error:", err);
      });

      await client.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
        const runSql: SqlRunner = async (query, params = []) => {
          const res = await client.query(query, params);
          return res.rows as Record<string, unknown>[];
        };
        const result = await fn(runSql);
        await client.query("COMMIT");
        return result;
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        throw err;
      } finally {
        await client.end().catch(() => {});
      }
    }
  );
}

export const BUSINESS_QUESTIONS = [
  "monthly_revenue",
  "top_products",
  "best_customers",
  "revenue_by_category",
  "revenue_by_city",
  "average_order_value",
  "recent_orders",
  "orders_by_status",
  "product_price_vs_sold_price",
  "customer_order_frequency",
] as const;

export type BusinessQuestion = (typeof BUSINESS_QUESTIONS)[number];

export const QUESTION_DESCRIPTIONS: Record<BusinessQuestion, string> = {
  monthly_revenue: "Monthly revenue, order count, and units sold",
  top_products: "Top selling products ranked by total revenue and units sold",
  best_customers: "Best customers ranked by total spend and order count",
  revenue_by_category: "Total revenue and units broken down by product category",
  revenue_by_city: "Total revenue and customer count broken down by city",
  average_order_value: "Overall total revenue, total orders, and average order value (AOV)",
  recent_orders: "10 most recent orders with customer details and order totals",
  orders_by_status: "Order count and revenue grouped by order status",
  product_price_vs_sold_price:
    "Compares current catalog_price in products against historical unit_price preserved on order_items",
  customer_order_frequency: "Customer order counts and date range of purchases",
};

export async function runBusinessQuestion(
  runSql: SqlRunner,
  orgId: string,
  question: BusinessQuestion
): Promise<Record<string, unknown>[]> {
  switch (question) {
    case "monthly_revenue":
      return runSql(
        `SELECT TO_CHAR(o.order_date, 'YYYY-MM') AS month,
                COUNT(DISTINCT o.order_id)::int AS order_count,
                SUM(oi.quantity)::int AS units_sold,
                ROUND(SUM(oi.quantity * oi.unit_price), 2)::float AS revenue
         FROM public.orders o
         JOIN public.order_items oi
           ON oi.org_id = o.org_id AND oi.order_id = o.order_id
         WHERE o.org_id = $1 AND o.status != 'cancelled'
         GROUP BY TO_CHAR(o.order_date, 'YYYY-MM')
         ORDER BY month ASC`,
        [orgId]
      );

    case "top_products":
      return runSql(
        `SELECT p.product_id,
                p.name AS product_name,
                c.name AS category_name,
                SUM(oi.quantity)::int AS units_sold,
                ROUND(SUM(oi.quantity * oi.unit_price), 2)::float AS revenue
         FROM public.order_items oi
         JOIN public.products p
           ON p.org_id = oi.org_id AND p.product_id = oi.product_id
         JOIN public.categories c
           ON c.org_id = p.org_id AND c.category_id = p.category_id
         WHERE oi.org_id = $1
         GROUP BY p.product_id, p.name, c.name
         ORDER BY revenue DESC, units_sold DESC`,
        [orgId]
      );

    case "best_customers":
      return runSql(
        `SELECT c.customer_id,
                c.name AS customer_name,
                c.city,
                COUNT(DISTINCT o.order_id)::int AS order_count,
                ROUND(SUM(oi.quantity * oi.unit_price), 2)::float AS total_spend
         FROM public.customers c
         JOIN public.orders o
           ON o.org_id = c.org_id AND o.customer_id = c.customer_id
         JOIN public.order_items oi
           ON oi.org_id = o.org_id AND oi.order_id = o.order_id
         WHERE c.org_id = $1 AND o.status != 'cancelled'
         GROUP BY c.customer_id, c.name, c.city
         ORDER BY total_spend DESC`,
        [orgId]
      );

    case "revenue_by_category":
      return runSql(
        `SELECT cat.name AS category_name,
                COUNT(DISTINCT p.product_id)::int AS product_count,
                SUM(oi.quantity)::int AS units_sold,
                ROUND(SUM(oi.quantity * oi.unit_price), 2)::float AS revenue
         FROM public.categories cat
         JOIN public.products p
           ON p.org_id = cat.org_id AND p.category_id = cat.category_id
         JOIN public.order_items oi
           ON oi.org_id = p.org_id AND oi.product_id = p.product_id
         WHERE cat.org_id = $1
         GROUP BY cat.category_id, cat.name
         ORDER BY revenue DESC`,
        [orgId]
      );

    case "revenue_by_city":
      return runSql(
        `SELECT c.city,
                COUNT(DISTINCT c.customer_id)::int AS customer_count,
                COUNT(DISTINCT o.order_id)::int AS order_count,
                ROUND(SUM(oi.quantity * oi.unit_price), 2)::float AS revenue
         FROM public.customers c
         JOIN public.orders o
           ON o.org_id = c.org_id AND o.customer_id = c.customer_id
         JOIN public.order_items oi
           ON oi.org_id = o.org_id AND oi.order_id = o.order_id
         WHERE c.org_id = $1
         GROUP BY c.city
         ORDER BY revenue DESC`,
        [orgId]
      );

    case "average_order_value":
      return runSql(
        `WITH order_totals AS (
           SELECT o.order_id,
                  SUM(oi.quantity * oi.unit_price) AS order_total
           FROM public.orders o
           JOIN public.order_items oi
             ON oi.org_id = o.org_id AND oi.order_id = o.order_id
           WHERE o.org_id = $1 AND o.status != 'cancelled'
           GROUP BY o.order_id
         )
         SELECT COUNT(*)::int AS total_orders,
                ROUND(SUM(order_total), 2)::float AS total_revenue,
                ROUND(AVG(order_total), 2)::float AS average_order_value
         FROM order_totals`,
        [orgId]
      );

    case "recent_orders":
      return runSql(
        `SELECT o.order_id,
                o.order_date::text,
                o.status,
                c.name AS customer_name,
                c.city,
                ROUND(SUM(oi.quantity * oi.unit_price), 2)::float AS order_total
         FROM public.orders o
         JOIN public.customers c
           ON c.org_id = o.org_id AND c.customer_id = o.customer_id
         JOIN public.order_items oi
           ON oi.org_id = o.org_id AND oi.order_id = o.order_id
         WHERE o.org_id = $1
         GROUP BY o.order_id, o.order_date, o.status, c.name, c.city
         ORDER BY o.order_date DESC, o.order_id DESC
         LIMIT 10`,
        [orgId]
      );

    case "orders_by_status":
      return runSql(
        `SELECT o.status,
                COUNT(DISTINCT o.order_id)::int AS order_count,
                ROUND(SUM(oi.quantity * oi.unit_price), 2)::float AS revenue
         FROM public.orders o
         JOIN public.order_items oi
           ON oi.org_id = o.org_id AND oi.order_id = o.order_id
         WHERE o.org_id = $1
         GROUP BY o.status
         ORDER BY order_count DESC`,
        [orgId]
      );

    case "product_price_vs_sold_price":
      return runSql(
        `SELECT p.product_id,
                p.name AS product_name,
                p.catalog_price::float AS current_catalog_price,
                MIN(oi.unit_price)::float AS lowest_sold_price,
                MAX(oi.unit_price)::float AS highest_sold_price,
                COUNT(*)::int AS line_item_count
         FROM public.products p
         JOIN public.order_items oi
           ON oi.org_id = p.org_id AND oi.product_id = p.product_id
         WHERE p.org_id = $1
         GROUP BY p.product_id, p.name, p.catalog_price
         ORDER BY p.name ASC`,
        [orgId]
      );

    case "customer_order_frequency":
      return runSql(
        `SELECT c.name AS customer_name,
                c.city,
                COUNT(o.order_id)::int AS total_orders,
                MIN(o.order_date)::text AS first_order_date,
                MAX(o.order_date)::text AS latest_order_date
         FROM public.customers c
         JOIN public.orders o
           ON o.org_id = c.org_id AND o.customer_id = c.customer_id
         WHERE c.org_id = $1
         GROUP BY c.customer_id, c.name, c.city
         ORDER BY total_orders DESC, c.name ASC`,
        [orgId]
      );
  }
}

export const DESIGN_COMPARISONS = [
  "customer_cities",
  "revenue_totals",
  "multi_product_rows",
] as const;

export type DesignComparison = (typeof DESIGN_COMPARISONS)[number];

export async function runDesignComparison(
  runSql: SqlRunner,
  orgId: string,
  comparison: DesignComparison
): Promise<{
  comparison: DesignComparison;
  flatResult: Record<string, unknown>[];
  normalizedResult: Record<string, unknown>[];
  explanation: string;
}> {
  switch (comparison) {
    case "customer_cities": {
      const flatResult = await runSql(
        `SELECT customer_name,
                ARRAY_AGG(DISTINCT customer_city ORDER BY customer_city) AS cities_found,
                COUNT(DISTINCT customer_city)::int AS distinct_city_count
         FROM staging.flat_sales
         WHERE org_id = $1
         GROUP BY customer_name
         HAVING COUNT(DISTINCT customer_city) > 1
         ORDER BY customer_name`,
        [orgId]
      );
      const normalizedResult = await runSql(
        `SELECT name AS customer_name,
                ARRAY[city] AS cities_found,
                1 AS distinct_city_count
         FROM public.customers
         WHERE org_id = $1
         ORDER BY name`,
        [orgId]
      );
      return {
        comparison,
        flatResult,
        normalizedResult,
        explanation:
          "In staging.flat_sales, customer_city is repeated on every order line. In the normalized 3NF schema, city lives once in public.customers.",
      };
    }

    case "revenue_totals": {
      const flatResult = await runSql(
        `SELECT ROUND(SUM(quantity * unit_price), 2)::float AS flat_total_revenue,
                COUNT(*)::int AS flat_row_count
         FROM staging.flat_sales
         WHERE org_id = $1`,
        [orgId]
      );
      const normalizedResult = await runSql(
        `SELECT ROUND(SUM(oi.quantity * oi.unit_price), 2)::float AS normalized_total_revenue,
                COUNT(*)::int AS order_item_count
         FROM public.order_items oi
         WHERE oi.org_id = $1`,
        [orgId]
      );
      return {
        comparison,
        flatResult,
        normalizedResult,
        explanation:
          "Multi-product rows in staging.flat_sales distort totals, whereas atomic 3NF order_items give exact line-level revenue.",
      };
    }

    case "multi_product_rows": {
      const flatResult = await runSql(
        `SELECT order_id, customer_name, products_text, quantity, unit_price::float
         FROM staging.flat_sales
         WHERE org_id = $1 AND products_text LIKE '%,%'
         ORDER BY order_id`,
        [orgId]
      );
      const normalizedResult = await runSql(
        `SELECT oi.order_id, oi.line_no, p.name AS product_name, oi.quantity, oi.unit_price::float
         FROM public.order_items oi
         JOIN public.products p
           ON p.org_id = oi.org_id AND p.product_id = oi.product_id
         WHERE oi.org_id = $1 AND oi.order_id IN (
           SELECT order_id FROM staging.flat_sales WHERE org_id = $1 AND products_text LIKE '%,%'
         )
         ORDER BY oi.order_id, oi.line_no`,
        [orgId]
      );
      return {
        comparison,
        flatResult,
        normalizedResult,
        explanation:
          "Comma-separated products violate 1NF. Normalizing to order_items gives each product its own row and foreign key.",
      };
    }
  }
}

export interface ListOrdersFilter {
  customerId?: string;
  productId?: string;
  status?: "pending" | "completed" | "cancelled";
  dateFrom?: string;
  dateTo?: string;
  cursor?: string;
  limit: number;
}

export async function listOrders(
  runSql: SqlRunner,
  orgId: string,
  filter: ListOrdersFilter
): Promise<{
  orders: Record<string, unknown>[];
  nextCursor: string | null;
  hasMore: boolean;
}> {
  const conditions: string[] = ["o.org_id = $1"];
  const params: unknown[] = [orgId];
  let idx = 2;

  if (filter.customerId) {
    conditions.push(`o.customer_id = $${idx++}`);
    params.push(filter.customerId);
  }
  if (filter.status) {
    conditions.push(`o.status = $${idx++}`);
    params.push(filter.status);
  }
  if (filter.dateFrom) {
    conditions.push(`o.order_date >= $${idx++}::date`);
    params.push(filter.dateFrom);
  }
  if (filter.dateTo) {
    conditions.push(`o.order_date <= $${idx++}::date`);
    params.push(filter.dateTo);
  }
  if (filter.productId) {
    conditions.push(
      `EXISTS (SELECT 1 FROM public.order_items pflt WHERE pflt.org_id = o.org_id AND pflt.order_id = o.order_id AND pflt.product_id = $${idx++})`
    );
    params.push(filter.productId);
  }
  if (filter.cursor) {
    const [cursorDate, cursorId] = filter.cursor.split("|");
    if (!cursorDate || !cursorId) {
      throw new Error("Invalid cursor format. Expected '<YYYY-MM-DD>|<order_id>'.");
    }
    conditions.push(`(o.order_date, o.order_id) < ($${idx++}::date, $${idx++})`);
    params.push(cursorDate, cursorId);
  }

  params.push(filter.limit + 1);
  const limitParam = `$${idx}`;

  const rows = await runSql(
    `SELECT o.order_id,
            o.order_date::text AS order_date,
            o.status,
            c.customer_id,
            c.name AS customer_name,
            c.city,
            COUNT(oi.line_no)::int AS item_count,
            COALESCE(ROUND(SUM(oi.quantity * oi.unit_price), 2), 0)::float AS order_total
     FROM public.orders o
     JOIN public.customers c
       ON c.org_id = o.org_id AND c.customer_id = o.customer_id
     LEFT JOIN public.order_items oi
       ON oi.org_id = o.org_id AND oi.order_id = o.order_id
     WHERE ${conditions.join(" AND ")}
     GROUP BY o.order_id, o.order_date, o.status, c.customer_id, c.name, c.city
     ORDER BY o.order_date DESC, o.order_id DESC
     LIMIT ${limitParam}`,
    params
  );

  const hasMore = rows.length > filter.limit;
  const orders = hasMore ? rows.slice(0, filter.limit) : rows;
  const last = orders[orders.length - 1];
  const nextCursor = hasMore && last ? `${last.order_date}|${last.order_id}` : null;

  return { orders, nextCursor, hasMore };
}

export interface CreateOrderInput {
  customerId: string;
  orderDate?: string;
  draftId?: string;
  items: Array<{ productId: string; quantity: number }>;
}

export async function resolveDraftOrderInputs(
  runSql: SqlRunner,
  orgId: string,
  customerId: string,
  items: Array<{ productId: string; quantity: number }>
): Promise<{
  customerId: string;
  customerName: string;
  items: Array<{ productId: string; productName: string; quantity: number; unitPrice: number }>;
}> {
  const custSql = `SELECT customer_id, name FROM public.customers WHERE org_id = $1 AND customer_id = $2`;
  assertQueryIncludesOrgFilter(custSql, "resolveDraftCustomer");
  const custRows = await runSql(custSql, [orgId, customerId]);
  if (custRows.length === 0) {
    throw new Error(`Not found: customer '${customerId}' does not exist.`);
  }
  const customerName = String(custRows[0].name);

  const resolvedItems: Array<{ productId: string; productName: string; quantity: number; unitPrice: number }> = [];
  for (const item of items) {
    const prodSql = `SELECT product_id, name, catalog_price::float AS catalog_price
       FROM public.products
       WHERE org_id = $1 AND product_id = $2`;
    assertQueryIncludesOrgFilter(prodSql, "resolveDraftProduct");
    const prodRows = await runSql(prodSql, [orgId, item.productId]);
    if (prodRows.length === 0) {
      throw new Error(`Not found: product '${item.productId}' does not exist.`);
    }
    resolvedItems.push({
      productId: String(prodRows[0].product_id),
      productName: String(prodRows[0].name),
      quantity: item.quantity,
      unitPrice: Number(prodRows[0].catalog_price),
    });
  }

  return { customerId, customerName, items: resolvedItems };
}

export async function createOrder(
  runSql: SqlRunner,
  orgId: string,
  input: CreateOrderInput
): Promise<{
  orderId: string;
  orderDate: string;
  status: string;
  customerId: string;
  customerName: string;
  itemCount: number;
  orderTotal: number;
  deduplicated?: boolean;
  items: Array<{ lineNo: number; productId: string; productName: string; quantity: number; unitPrice: number }>;
}> {
  if (input.draftId) {
    const dupCheckSql = `SELECT order_id FROM public.orders WHERE org_id = $1 AND draft_id = $2 LIMIT 1`;
    assertQueryIncludesOrgFilter(dupCheckSql, "createOrderDraftIdempotency");
    const dupRows = await runSql(dupCheckSql, [orgId, input.draftId]);
    if (dupRows.length > 0) {
      const existingOrder = await getOrderById(runSql, orgId, String(dupRows[0].order_id));
      if (existingOrder) {
        return {
          orderId: String(existingOrder.order_id),
          orderDate: String(existingOrder.order_date),
          status: String(existingOrder.status),
          customerId: String(existingOrder.customer_id),
          customerName: String(existingOrder.customer_name),
          itemCount: existingOrder.items.length,
          orderTotal: Number(existingOrder.order_total),
          deduplicated: true,
          items: existingOrder.items.map((it) => ({
            lineNo: Number(it.line_no),
            productId: String(it.product_id),
            productName: String(it.product_name),
            quantity: Number(it.quantity),
            unitPrice: Number(it.unit_price),
          })),
        };
      }
    }
  }

  const custRows = await runSql(
    `SELECT customer_id, name FROM public.customers WHERE org_id = $1 AND customer_id = $2`,
    [orgId, input.customerId]
  );
  if (custRows.length === 0) {
    throw new Error(`Not found: customer '${input.customerId}' does not exist.`);
  }
  const customerName = String(custRows[0].name);

  const orderId = `ORD-${Date.now().toString(36).toUpperCase()}-${Math.random()
    .toString(36)
    .substring(2, 6)
    .toUpperCase()}`;
  const orderDate = input.orderDate || new Date().toISOString().slice(0, 10);
  const status = "pending";

  await runSql(
    `INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status, draft_id)
     VALUES ($1, $2, $3, $4::date, $5, $6)`,
    [orgId, orderId, input.customerId, orderDate, status, input.draftId ?? null]
  );

  const insertedItems: Array<{
    lineNo: number;
    productId: string;
    productName: string;
    quantity: number;
    unitPrice: number;
  }> = [];

  let orderTotal = 0;

  for (let i = 0; i < input.items.length; i++) {
    const item = input.items[i];
    const lineNo = i + 1;

    const prodRows = await runSql(
      `SELECT product_id, name, catalog_price::float AS catalog_price
       FROM public.products
       WHERE org_id = $1 AND product_id = $2`,
      [orgId, item.productId]
    );
    if (prodRows.length === 0) {
      throw new Error(`Not found: product '${item.productId}' does not exist.`);
    }

    const productName = String(prodRows[0].name);
    const unitPrice = Number(prodRows[0].catalog_price);

    await runSql(
      `INSERT INTO public.order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [orgId, orderId, lineNo, item.productId, item.quantity, unitPrice]
    );

    orderTotal += item.quantity * unitPrice;
    insertedItems.push({
      lineNo,
      productId: item.productId,
      productName,
      quantity: item.quantity,
      unitPrice,
    });
  }

  return {
    orderId,
    orderDate,
    status,
    customerId: input.customerId,
    customerName,
    itemCount: insertedItems.length,
    orderTotal: Math.round(orderTotal * 100) / 100,
    items: insertedItems,
  };
}

/**
 * Cancels an existing `'pending'` order inside `orgId` (never allows cancelling an already completed/cancelled order).
 */
export async function cancelOrder(
  runSql: SqlRunner,
  orgId: string,
  orderId: string
): Promise<{
  orderId: string;
  previousStatus: string;
  status: "cancelled";
} | null> {
  const selSql = `SELECT order_id, status
     FROM public.orders
     WHERE org_id = $1 AND order_id = $2
     LIMIT 1`;
  assertQueryIncludesOrgFilter(selSql, "cancelOrder.select");
  const rows = await runSql(selSql, [orgId, orderId]);
  if (rows.length === 0) return null;

  const previousStatus = String(rows[0].status);
  if (previousStatus !== "pending") {
    throw new Error(`Order '${orderId}' cannot be cancelled because its status is '${previousStatus}'.`);
  }

  const updSql = `UPDATE public.orders
     SET status = 'cancelled'
     WHERE org_id = $1 AND order_id = $2 AND status = 'pending'
     RETURNING order_id`;
  assertQueryIncludesOrgFilter(updSql, "cancelOrder.update");
  await runSql(updSql, [orgId, orderId]);

  return {
    orderId,
    previousStatus,
    status: "cancelled",
  };
}

export interface CompanySettings {
  orgId: string;
  currency: "PKR" | "USD" | "EUR" | "GBP" | "AED";
  fiscalYearStartMonth: number;
  salesThreshold: number;
  source?: "kv_cache" | "neon_db";
}

const DEFAULT_SETTINGS: Omit<CompanySettings, "orgId"> = {
  currency: "PKR",
  fiscalYearStartMonth: 7,
  salesThreshold: 1000,
};

/**
 * Fetches per-company settings, checking KV cache (`org:<orgId>:settings`) first
 * and falling back to Neon Postgres (`public.company_settings`) under RLS.
 */
export async function getCompanySettings(
  env: DbEnv,
  ctx: Pick<TenantContext, "orgId" | "tier">,
  runnerOverride?: SqlRunner
): Promise<CompanySettings> {
  const cacheKey = tenantKey(ctx, "settings");
  if (env.TENANT_KV) {
    const cached = await env.TENANT_KV.get(cacheKey);
    if (cached) {
      try {
        const parsed = JSON.parse(cached) as CompanySettings;
        return { ...parsed, orgId: ctx.orgId, source: "kv_cache" };
      } catch {
        // Fall through to DB
      }
    }
  }

  const row = await forTenant(
    env,
    ctx,
    async (tx) => {
      const rows = await tx(
        `SELECT currency, fiscal_year_start_month, sales_threshold::float AS sales_threshold
         FROM public.company_settings
         WHERE org_id = $1`,
        [ctx.orgId]
      );
      return rows[0] ?? null;
    },
    runnerOverride
  );

  const settings: CompanySettings = row
    ? {
        orgId: ctx.orgId,
        currency: String(row.currency) as CompanySettings["currency"],
        fiscalYearStartMonth: Number(row.fiscal_year_start_month),
        salesThreshold: Number(row.sales_threshold),
        source: "neon_db",
      }
    : { orgId: ctx.orgId, ...DEFAULT_SETTINGS, source: "neon_db" };

  if (env.TENANT_KV) {
    await env.TENANT_KV.put(cacheKey, JSON.stringify(settings), { expirationTtl: 60 });
  }

  return settings;
}

/**
 * Updates per-company settings in Neon Postgres under RLS and invalidates KV cache.
 */
export async function updateCompanySettings(
  env: DbEnv,
  ctx: Pick<TenantContext, "orgId" | "tier">,
  updates: {
    currency: CompanySettings["currency"];
    fiscalYearStartMonth: number;
    salesThreshold: number;
  },
  runnerOverride?: SqlRunner
): Promise<CompanySettings> {
  await forTenant(
    env,
    ctx,
    async (tx) => {
      await tx(
        `INSERT INTO public.company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_at)
         VALUES ($1, $2, $3, $4, NOW())
         ON CONFLICT (org_id) DO UPDATE SET
           currency = EXCLUDED.currency,
           fiscal_year_start_month = EXCLUDED.fiscal_year_start_month,
           sales_threshold = EXCLUDED.sales_threshold,
           updated_at = NOW()`,
        [ctx.orgId, updates.currency, updates.fiscalYearStartMonth, updates.salesThreshold]
      );
    },
    runnerOverride
  );

  if (env.TENANT_KV) {
    await env.TENANT_KV.delete(tenantKey(ctx, "settings"));
  }

  return {
    orgId: ctx.orgId,
    ...updates,
    source: "neon_db",
  };
}

/**
 * Fetches a single order and its line items strictly within the caller's tenant.
 * Returns null whether the order is missing or belongs to another company.
 */
export async function getOrderById(
  runSql: SqlRunner,
  orgId: string,
  orderId: string
): Promise<{
  order_id: string;
  order_date: string;
  status: string;
  customer_id: string;
  customer_name: string;
  city: string;
  order_total: number;
  items: Array<{
    line_no: number;
    product_id: string;
    product_name: string;
    quantity: number;
    unit_price: number;
    line_total: number;
  }>;
} | null> {
  const orderRows = await runSql(
    `SELECT o.order_id,
            o.order_date::text AS order_date,
            o.status,
            c.customer_id,
            c.name AS customer_name,
            c.city
     FROM public.orders o
     JOIN public.customers c
       ON c.org_id = o.org_id AND c.customer_id = o.customer_id
     WHERE o.org_id = $1 AND o.order_id = $2`,
    [orgId, orderId]
  );
  if (orderRows.length === 0) return null;

  const itemRows = await runSql(
    `SELECT oi.line_no::int AS line_no,
            oi.product_id,
            p.name AS product_name,
            oi.quantity::int AS quantity,
            oi.unit_price::float AS unit_price,
            ROUND(oi.quantity * oi.unit_price, 2)::float AS line_total
     FROM public.order_items oi
     JOIN public.products p
       ON p.org_id = oi.org_id AND p.product_id = oi.product_id
     WHERE oi.org_id = $1 AND oi.order_id = $2
     ORDER BY oi.line_no ASC`,
    [orgId, orderId]
  );

  const items = itemRows.map((r) => ({
    line_no: Number(r.line_no),
    product_id: String(r.product_id),
    product_name: String(r.product_name),
    quantity: Number(r.quantity),
    unit_price: Number(r.unit_price),
    line_total: Number(r.line_total),
  }));

  const order_total =
    Math.round(items.reduce((acc, it) => acc + it.line_total, 0) * 100) / 100;

  return {
    order_id: String(orderRows[0].order_id),
    order_date: String(orderRows[0].order_date),
    status: String(orderRows[0].status),
    customer_id: String(orderRows[0].customer_id),
    customer_name: String(orderRows[0].customer_name),
    city: String(orderRows[0].city),
    order_total,
    items,
  };
}

export interface PolicySearchMatch {
  documentId: string;
  title: string;
  lineNo: number;
  content: string;
  similarity: number;
}

export interface PolicySearchResult {
  orgId: string;
  abstained: boolean;
  threshold: number;
  topSimilarity: number;
  passages: PolicySearchMatch[];
  message: string;
}

/**
 * Searches `public.policy_passages` by cosine distance (`<=>`) strictly within `orgId` (RLS).
 * Abstains if the closest passage falls below `threshold`.
 */
export async function searchSalesPolicy(
  runSql: SqlRunner,
  orgId: string,
  queryVec: number[],
  threshold = POLICY_SIMILARITY_THRESHOLD
): Promise<PolicySearchResult> {
  const sql = `SELECT p.document_id,
            d.title,
            p.line_no::int AS line_no,
            p.content,
            ROUND((1 - (p.embedding <=> $2::vector))::numeric, 4)::float AS similarity
     FROM public.policy_passages p
     JOIN public.policy_documents d
       ON d.org_id = p.org_id AND d.document_id = p.document_id
     WHERE p.org_id = $1
     ORDER BY p.embedding <=> $2::vector ASC
     LIMIT 3`;
  assertQueryIncludesOrgFilter(sql, "searchSalesPolicy");

  const vecLiteral = formatPgVector(queryVec);
  const rows = await runSql(sql, [orgId, vecLiteral]);

  const topSimilarity = rows.length > 0 ? Number(rows[0].similarity) : 0;
  if (rows.length === 0 || topSimilarity < threshold) {
    return {
      orgId,
      abstained: true,
      threshold,
      topSimilarity,
      passages: [],
      message:
        "Not covered by company policies (no passage met the similarity threshold). Tell the user honestly that the policies do not cover this question and advise checking with a manager.",
    };
  }

  const passages: PolicySearchMatch[] = rows
    .filter((r) => Number(r.similarity) >= threshold)
    .map((r) => ({
      documentId: String(r.document_id),
      title: String(r.title),
      lineNo: Number(r.line_no),
      content: String(r.content),
      similarity: Number(r.similarity),
    }));

  return {
    orgId,
    abstained: false,
    threshold,
    topSimilarity,
    passages,
    message: `Found ${passages.length} relevant policy passage(s). Cite documentId and lineNo for every claim.`,
  };
}

export interface ProductSearchMatch {
  productId: string;
  name: string;
  category: string;
  catalogPrice: number;
  description: string;
  similarity: number;
}

/**
 * Hybrid product search combining cosine similarity on `description_embedding`
 * with exact SKU/code matching when a product ID or name token appears in the query.
 */
export async function findProductsByMeaning(
  runSql: SqlRunner,
  orgId: string,
  query: string,
  queryVec: number[],
  threshold = PRODUCT_SIMILARITY_THRESHOLD
): Promise<{
  orgId: string;
  abstained: boolean;
  products: ProductSearchMatch[];
  message: string;
}> {
  const sql = `SELECT p.product_id,
            p.name,
            c.name AS category,
            p.catalog_price::float AS catalog_price,
            p.description,
            CASE
              WHEN p.product_id ILIKE $3 OR p.name ILIKE $3 THEN 0.99
              WHEN p.description_embedding IS NULL THEN 0
              ELSE ROUND((1 - (p.description_embedding <=> $2::vector))::numeric, 4)::float
            END AS similarity
     FROM public.products p
     JOIN public.categories c
       ON c.org_id = p.org_id AND c.category_id = p.category_id
     WHERE p.org_id = $1
     ORDER BY similarity DESC, p.name ASC
     LIMIT 3`;
  assertQueryIncludesOrgFilter(sql, "findProductsByMeaning");

  const vecLiteral = formatPgVector(queryVec);
  const codeTerm = `%${query.trim().replace(/\s+/g, "%")}%`;
  const rows = await runSql(sql, [orgId, vecLiteral, codeTerm]);

  const topSim = rows.length > 0 ? Number(rows[0].similarity) : 0;
  if (rows.length === 0 || topSim < threshold) {
    return {
      orgId,
      abstained: true,
      products: [],
      message: "No matching products found in the company catalog for that query.",
    };
  }

  const products: ProductSearchMatch[] = rows
    .filter((r) => Number(r.similarity) >= threshold)
    .map((r) => ({
      productId: String(r.product_id),
      name: String(r.name),
      category: String(r.category),
      catalogPrice: Number(r.catalog_price),
      description: String(r.description),
      similarity: Number(r.similarity),
    }));

  return {
    orgId,
    abstained: false,
    products,
    message: `Found ${products.length} matching product(s) in catalog.`,
  };
}

/**
 * Replaces a company's policy document and its rule passages atomically inside `forTenant`.
 */
export async function upsertPolicyDocument(
  runSql: SqlRunner,
  orgId: string,
  documentId: string,
  title: string,
  passages: Array<{ lineNo: number; content: string; embedding: number[] }>
): Promise<{ documentId: string; title: string; passageCount: number }> {
  const deleteSql = `DELETE FROM public.policy_documents WHERE org_id = $1 AND document_id = $2`;
  const insertDocSql = `INSERT INTO public.policy_documents (org_id, document_id, title, updated_at)
     VALUES ($1, $2, $3, NOW())`;
  assertQueryIncludesOrgFilter(deleteSql, "upsertPolicyDocument.delete");
  assertQueryIncludesOrgFilter(insertDocSql, "upsertPolicyDocument.insertDoc");

  await runSql(deleteSql, [orgId, documentId]);
  await runSql(insertDocSql, [orgId, documentId, title]);

  if (passages.length > 0) {
    const placeholders: string[] = [];
    const params: unknown[] = [orgId, documentId];
    let idx = 3;
    for (const p of passages) {
      placeholders.push(`($1, $2, $${idx++}, $${idx++}, $${idx++}::vector)`);
      params.push(p.lineNo, p.content, formatPgVector(p.embedding));
    }
    await runSql(
      `INSERT INTO public.policy_passages (org_id, document_id, line_no, content, embedding)
       VALUES ${placeholders.join(", ")}`,
      params
    );
  }

  return { documentId, title, passageCount: passages.length };
}

/**
 * Seeds policy documents and product catalog descriptions + embeddings for a tenant
 * using a single batched embedding request and multi-row inserts to minimize Worker CPU/subrequests.
 */
export async function seedCompanyEmbeddings(
  runSql: SqlRunner,
  orgId: string,
  policyDocs: SeedPolicyDoc[],
  env?: EmbeddingEnv
): Promise<void> {
  const allTexts: string[] = PRODUCT_CATALOG_SEED.map((p) => `${p.name}: ${p.description}`);
  for (const doc of policyDocs) {
    for (const rule of doc.rules) {
      allTexts.push(rule);
    }
  }

  const allVectors = await embedTexts(allTexts, env);
  let cursor = 0;

  if (PRODUCT_CATALOG_SEED.length > 0) {
    const prodPlaceholders: string[] = [];
    const prodParams: unknown[] = [orgId];
    let idx = 2;
    for (const prod of PRODUCT_CATALOG_SEED) {
      const vec = allVectors[cursor++];
      prodPlaceholders.push(
        `($1, $${idx++}, $${idx++}, $${idx++}, $${idx++}, $${idx++}, $${idx++}::vector)`
      );
      prodParams.push(
        prod.productId,
        prod.categoryId,
        prod.name,
        prod.catalogPrice,
        prod.description,
        formatPgVector(vec)
      );
    }
    const upsertProdSql = `INSERT INTO public.products (org_id, product_id, category_id, name, catalog_price, description, description_embedding)
       VALUES ${prodPlaceholders.join(", ")}
       ON CONFLICT (org_id, product_id) DO UPDATE SET
         description = EXCLUDED.description,
         description_embedding = EXCLUDED.description_embedding`;
    assertQueryIncludesOrgFilter(upsertProdSql, "seedCompanyEmbeddings.products");
    await runSql(upsertProdSql, prodParams);
  }

  if (policyDocs.length > 0) {
    const docIds = policyDocs.map((d) => d.documentId);
    const delDocsSql = `DELETE FROM public.policy_documents WHERE org_id = $1 AND document_id = ANY($2::text[])`;
    assertQueryIncludesOrgFilter(delDocsSql, "seedCompanyEmbeddings.deleteDocs");
    await runSql(delDocsSql, [orgId, docIds]);

    const docPlaceholders: string[] = [];
    const docParams: unknown[] = [orgId];
    let dIdx = 2;
    for (const doc of policyDocs) {
      docPlaceholders.push(`($1, $${dIdx++}, $${dIdx++}, NOW())`);
      docParams.push(doc.documentId, doc.title);
    }
    await runSql(
      `INSERT INTO public.policy_documents (org_id, document_id, title, updated_at)
       VALUES ${docPlaceholders.join(", ")}`,
      docParams
    );

    const passPlaceholders: string[] = [];
    const passParams: unknown[] = [orgId];
    let pIdx = 2;
    for (const doc of policyDocs) {
      for (let i = 0; i < doc.rules.length; i++) {
        const vec = allVectors[cursor++];
        passPlaceholders.push(
          `($1, $${pIdx++}, $${pIdx++}, $${pIdx++}, $${pIdx++}::vector)`
        );
        passParams.push(doc.documentId, i + 1, doc.rules[i], formatPgVector(vec));
      }
    }
    if (passPlaceholders.length > 0) {
      await runSql(
        `INSERT INTO public.policy_passages (org_id, document_id, line_no, content, embedding)
         VALUES ${passPlaceholders.join(", ")}`,
        passParams
      );
    }
  }
}

export interface OrderFormOptions {
  customers: Array<{ customerId: string; name: string; city: string }>;
  products: Array<{ productId: string; name: string; catalogPrice: number }>;
}

/**
 * Fetches active customers and products strictly for the signed-in company (RLS)
 * so the `OrderForm` MCP App widget starts pre-populated without leaking other tenants.
 */
export async function getOrderFormOptions(
  runSql: SqlRunner,
  orgId: string
): Promise<OrderFormOptions> {
  const custSql = `SELECT customer_id, name, city
     FROM public.customers
     WHERE org_id = $1
     ORDER BY name ASC
     LIMIT 100`;
  const prodSql = `SELECT product_id, name, catalog_price::float AS catalog_price
     FROM public.products
     WHERE org_id = $1
     ORDER BY name ASC
     LIMIT 100`;
  assertQueryIncludesOrgFilter(custSql, "getOrderFormOptions.customers");
  assertQueryIncludesOrgFilter(prodSql, "getOrderFormOptions.products");

  const customerRows = await runSql(custSql, [orgId]);
  const productRows = await runSql(prodSql, [orgId]);

  return {
    customers: customerRows.map((c) => ({
      customerId: String(c.customer_id),
      name: String(c.name),
      city: String(c.city),
    })),
    products: productRows.map((p) => ({
      productId: String(p.product_id),
      name: String(p.name),
      catalogPrice: Number(p.catalog_price),
    })),
  };
}

/**
 * Enforces a hard character budget (default 32 KiB) on widget tool-result JSON so host truncation
 * never breaks `JSON.parse` inside the iframe.
 */
export function budgetOrdersPayload(
  orgId: string,
  orders: Record<string, unknown>[],
  hasMore: boolean,
  nextCursor: string | null,
  maxChars = 32_768
): {
  orgId: string;
  count: number;
  hasMore: boolean;
  nextCursor: string | null;
  truncated: boolean;
  orders: Record<string, unknown>[];
} {
  let slice = orders;
  let truncated = false;
  let payload = {
    orgId,
    count: slice.length,
    hasMore,
    nextCursor,
    truncated,
    orders: slice,
  };

  while (slice.length > 1 && JSON.stringify(payload).length > maxChars) {
    slice = slice.slice(0, Math.max(1, Math.floor(slice.length * 0.75)));
    truncated = true;
    payload = {
      orgId,
      count: slice.length,
      hasMore: true,
      nextCursor,
      truncated,
      orders: slice,
    };
  }

  return payload;
}

export interface UpsertCompanyPlaybookInput {
  salesTarget: string;
  productTerms: string;
  signoffSteps: string;
}

const DEFAULT_PLAYBOOK = {
  salesTarget: "Maintain balanced monthly wholesale and retail order growth.",
  productTerms: "Apply standard company discount and credit policy limits.",
  signoffSteps: "Obtain sales manager review before approving non-standard rebates.",
};

/**
 * Loads the signed-in company's playbook row from `public.company_playbooks` under RLS.
 * Falls back to neutral Stockroom defaults if no custom row has been saved yet.
 */
export async function getCompanyPlaybook(
  runSql: SqlRunner,
  orgId: string
): Promise<{
  orgId: string;
  salesTarget: string;
  productTerms: string;
  signoffSteps: string;
  updatedAt: string;
}> {
  const sql = `SELECT org_id, sales_target, product_terms, signoff_steps, updated_at
     FROM public.company_playbooks
     WHERE org_id = $1
     LIMIT 1`;
  assertQueryIncludesOrgFilter(sql, "getCompanyPlaybook");

  const rows = await runSql(sql, [orgId]);
  if (rows.length === 0) {
    return {
      orgId,
      ...DEFAULT_PLAYBOOK,
      updatedAt: "1970-01-01T00:00:00.000Z",
    };
  }

  const row = rows[0];
  return {
    orgId: String(row.org_id),
    salesTarget: String(row.sales_target),
    productTerms: String(row.product_terms),
    signoffSteps: String(row.signoff_steps),
    updatedAt: row.updated_at ? new Date(String(row.updated_at)).toISOString() : new Date().toISOString(),
  };
}

/**
 * Inserts or updates the caller's company playbook settings in `public.company_playbooks` under RLS.
 */
export async function upsertCompanyPlaybook(
  runSql: SqlRunner,
  orgId: string,
  input: UpsertCompanyPlaybookInput
): Promise<{
  orgId: string;
  salesTarget: string;
  productTerms: string;
  signoffSteps: string;
  updatedAt: string;
}> {
  const sql = `INSERT INTO public.company_playbooks (org_id, sales_target, product_terms, signoff_steps, updated_at)
     VALUES ($1, $2, $3, $4, NOW())
     ON CONFLICT (org_id) DO UPDATE SET
       sales_target = EXCLUDED.sales_target,
       product_terms = EXCLUDED.product_terms,
       signoff_steps = EXCLUDED.signoff_steps,
       updated_at = NOW()
     RETURNING org_id, sales_target, product_terms, signoff_steps, updated_at`;
  assertQueryIncludesOrgFilter(sql, "upsertCompanyPlaybook");

  const rows = await runSql(sql, [
    orgId,
    input.salesTarget,
    input.productTerms,
    input.signoffSteps,
  ]);
  const saved = rows[0] ?? {};
  return {
    orgId,
    salesTarget: String(saved.sales_target ?? input.salesTarget),
    productTerms: String(saved.product_terms ?? input.productTerms),
    signoffSteps: String(saved.signoff_steps ?? input.signoffSteps),
    updatedAt: saved.updated_at
      ? new Date(String(saved.updated_at)).toISOString()
      : new Date().toISOString(),
  };
}

export type KpiPeriod = "this_month" | "last_quarter" | "this_quarter" | "ytd";

export interface SalesKpiSnapshot {
  orgId: string;
  period: KpiPeriod;
  periodLabel: string;
  startDate: string;
  endDate: string;
  totalOrders: number;
  completedOrders: number;
  pendingOrders: number;
  totalUnits: number;
  totalRevenue: number;
  averageOrderValue: number;
  previousRevenue: number | null;
  revenueChangePct: number | null;
  forecastRevenue: number;
  forecastBasis: string;
  topProduct: { name: string; revenue: number } | null;
  topCustomer: { name: string; revenue: number } | null;
}

function isoUtcDate(year: number, monthIndex0: number, day: number): string {
  return new Date(Date.UTC(year, monthIndex0, day)).toISOString().slice(0, 10);
}

function monthLastDay(year: number, monthIndex0: number): number {
  return new Date(Date.UTC(year, monthIndex0 + 1, 0)).getUTCDate();
}

export function resolveKpiPeriodWindow(
  period: KpiPeriod,
  nowDate = new Date()
): {
  periodLabel: string;
  startDate: string;
  endDate: string;
  prevStartDate: string;
  prevEndDate: string;
  elapsedDays: number;
  totalDays: number;
  isClosedPeriod: boolean;
} {
  const y = nowDate.getUTCFullYear();
  const m = nowDate.getUTCMonth();
  const d = nowDate.getUTCDate();
  const q = Math.floor(m / 3);
  const msPerDay = 86_400_000;

  if (period === "this_month") {
    const startDate = isoUtcDate(y, m, 1);
    const totalDays = monthLastDay(y, m);
    const endDate = isoUtcDate(y, m, totalDays);
    const pm = m === 0 ? 11 : m - 1;
    const py = m === 0 ? y - 1 : y;
    const prevStartDate = isoUtcDate(py, pm, 1);
    const prevEndDate = isoUtcDate(py, pm, monthLastDay(py, pm));
    return {
      periodLabel: `${y}-${String(m + 1).padStart(2, "0")}`,
      startDate,
      endDate,
      prevStartDate,
      prevEndDate,
      elapsedDays: Math.max(1, d),
      totalDays,
      isClosedPeriod: false,
    };
  }

  if (period === "this_quarter") {
    const qStartM = q * 3;
    const qEndM = qStartM + 2;
    const startDate = isoUtcDate(y, qStartM, 1);
    const endDate = isoUtcDate(y, qEndM, monthLastDay(y, qEndM));
    const pq = q === 0 ? 3 : q - 1;
    const pqY = q === 0 ? y - 1 : y;
    const prevStartDate = isoUtcDate(pqY, pq * 3, 1);
    const prevEndDate = isoUtcDate(pqY, pq * 3 + 2, monthLastDay(pqY, pq * 3 + 2));
    const startMs = Date.UTC(y, qStartM, 1);
    const todayMs = Date.UTC(y, m, d);
    const endMs = Date.UTC(y, qEndM, monthLastDay(y, qEndM));
    return {
      periodLabel: `Q${q + 1} ${y}`,
      startDate,
      endDate,
      prevStartDate,
      prevEndDate,
      elapsedDays: Math.max(1, Math.floor((todayMs - startMs) / msPerDay) + 1),
      totalDays: Math.max(1, Math.floor((endMs - startMs) / msPerDay) + 1),
      isClosedPeriod: false,
    };
  }

  if (period === "last_quarter") {
    const lq = q === 0 ? 3 : q - 1;
    const lqY = q === 0 ? y - 1 : y;
    const startDate = isoUtcDate(lqY, lq * 3, 1);
    const endDate = isoUtcDate(lqY, lq * 3 + 2, monthLastDay(lqY, lq * 3 + 2));
    const pq = lq === 0 ? 3 : lq - 1;
    const pqY = lq === 0 ? lqY - 1 : lqY;
    const prevStartDate = isoUtcDate(pqY, pq * 3, 1);
    const prevEndDate = isoUtcDate(pqY, pq * 3 + 2, monthLastDay(pqY, pq * 3 + 2));
    const startMs = Date.UTC(lqY, lq * 3, 1);
    const endMs = Date.UTC(lqY, lq * 3 + 2, monthLastDay(lqY, lq * 3 + 2));
    const days = Math.max(1, Math.floor((endMs - startMs) / msPerDay) + 1);
    return {
      periodLabel: `Q${lq + 1} ${lqY}`,
      startDate,
      endDate,
      prevStartDate,
      prevEndDate,
      elapsedDays: days,
      totalDays: days,
      isClosedPeriod: true,
    };
  }

  // ytd
  const startDate = isoUtcDate(y, 0, 1);
  const endDate = isoUtcDate(y, m, d);
  const startMs = Date.UTC(y, 0, 1);
  const endMs = Date.UTC(y, m, d);
  const yearEndMs = Date.UTC(y, 11, 31);
  return {
    periodLabel: `YTD ${y}`,
    startDate,
    endDate,
    prevStartDate: isoUtcDate(y - 1, 0, 1),
    prevEndDate: isoUtcDate(y - 1, m, Math.min(d, monthLastDay(y - 1, m))),
    elapsedDays: Math.max(1, Math.floor((endMs - startMs) / msPerDay) + 1),
    totalDays: Math.max(1, Math.floor((yearEndMs - startMs) / msPerDay) + 1),
    isClosedPeriod: false,
  };
}

export function computePeriodForecast(params: {
  totalRevenue: number;
  previousRevenue: number;
  periodLabel: string;
  elapsedDays: number;
  totalDays: number;
  isClosedPeriod: boolean;
}): { forecastRevenue: number; forecastBasis: string } {
  const { totalRevenue, previousRevenue, periodLabel, elapsedDays, totalDays, isClosedPeriod } = params;
  if (isClosedPeriod) {
    if (previousRevenue > 0) {
      const rawGrowth = (totalRevenue - previousRevenue) / previousRevenue;
      const dampedGrowth = Math.max(-0.25, Math.min(0.25, rawGrowth * 0.5));
      const rawPct = (rawGrowth * 100).toFixed(1);
      const appliedPct = (dampedGrowth * 100).toFixed(1);
      return {
        forecastRevenue: Math.round(totalRevenue * (1 + dampedGrowth) * 100) / 100,
        forecastBasis: `Historical trend forecast (${rawGrowth >= 0 ? "+" : ""}${rawPct}% QoQ, 0.5x damped & capped at ${dampedGrowth >= 0 ? "+" : ""}${appliedPct}% over ${periodLabel})`,
      };
    }
    return {
      forecastRevenue: Math.round(totalRevenue * 100) / 100,
      forecastBasis: `Flat baseline from ${periodLabel} (no prior quarter baseline available)`,
    };
  }
  if (totalRevenue > 0) {
    return {
      forecastRevenue: Math.round((totalRevenue / elapsedDays) * totalDays * 100) / 100,
      forecastBasis: `Linear run-rate (${elapsedDays}/${totalDays} days elapsed)`,
    };
  }
  return {
    forecastRevenue: previousRevenue,
    forecastBasis:
      previousRevenue > 0
        ? "Baseline from prior period (no orders yet in current window)"
        : "No historical run-rate available yet",
  };
}

/**
 * Computes period sales KPIs, prior-period delta, and forecast directly in Neon under RLS.
 */
export async function getSalesKpis(
  runSql: SqlRunner,
  orgId: string,
  period: KpiPeriod,
  nowDate = new Date()
): Promise<SalesKpiSnapshot> {
  const w = resolveKpiPeriodWindow(period, nowDate);

  const aggSql = `SELECT
        COUNT(DISTINCT CASE WHEN o.status != 'cancelled' THEN o.order_id END)::int AS active_orders,
        COUNT(DISTINCT CASE WHEN o.status = 'completed' THEN o.order_id END)::int AS completed_orders,
        COUNT(DISTINCT CASE WHEN o.status = 'pending' THEN o.order_id END)::int AS pending_orders,
        COALESCE(SUM(CASE WHEN o.status != 'cancelled' THEN oi.quantity ELSE 0 END), 0)::int AS total_units,
        COALESCE(ROUND(SUM(CASE WHEN o.status != 'cancelled' THEN oi.quantity * oi.unit_price ELSE 0 END), 2), 0)::float AS total_revenue
     FROM public.orders o
     LEFT JOIN public.order_items oi
       ON oi.org_id = o.org_id AND oi.order_id = o.order_id
     WHERE o.org_id = $1 AND o.order_date >= $2::date AND o.order_date <= $3::date`;
  assertQueryIncludesOrgFilter(aggSql, "getSalesKpis.current");

  const prevSql = `SELECT
        COALESCE(ROUND(SUM(CASE WHEN o.status != 'cancelled' THEN oi.quantity * oi.unit_price ELSE 0 END), 2), 0)::float AS prev_revenue
     FROM public.orders o
     LEFT JOIN public.order_items oi
       ON oi.org_id = o.org_id AND oi.order_id = o.order_id
     WHERE o.org_id = $1 AND o.order_date >= $2::date AND o.order_date <= $3::date`;
  assertQueryIncludesOrgFilter(prevSql, "getSalesKpis.prev");

  const topProdSql = `SELECT p.name AS product_name,
        COALESCE(ROUND(SUM(oi.quantity * oi.unit_price), 2), 0)::float AS revenue
     FROM public.orders o
     JOIN public.order_items oi
       ON oi.org_id = o.org_id AND oi.order_id = o.order_id
     JOIN public.products p
       ON p.org_id = oi.org_id AND p.product_id = oi.product_id
     WHERE o.org_id = $1 AND o.status != 'cancelled' AND o.order_date >= $2::date AND o.order_date <= $3::date
     GROUP BY p.product_id, p.name
     ORDER BY revenue DESC
     LIMIT 1`;
  assertQueryIncludesOrgFilter(topProdSql, "getSalesKpis.topProduct");

  const topCustSql = `SELECT c.name AS customer_name,
        COALESCE(ROUND(SUM(oi.quantity * oi.unit_price), 2), 0)::float AS revenue
     FROM public.orders o
     JOIN public.customers c
       ON c.org_id = o.org_id AND c.customer_id = o.customer_id
     JOIN public.order_items oi
       ON oi.org_id = o.org_id AND oi.order_id = o.order_id
     WHERE o.org_id = $1 AND o.status != 'cancelled' AND o.order_date >= $2::date AND o.order_date <= $3::date
     GROUP BY c.customer_id, c.name
     ORDER BY revenue DESC
     LIMIT 1`;
  assertQueryIncludesOrgFilter(topCustSql, "getSalesKpis.topCustomer");

  const [curRows, prevRows, prodRows, custRows] = await Promise.all([
    runSql(aggSql, [orgId, w.startDate, w.endDate]),
    runSql(prevSql, [orgId, w.prevStartDate, w.prevEndDate]),
    runSql(topProdSql, [orgId, w.startDate, w.endDate]),
    runSql(topCustSql, [orgId, w.startDate, w.endDate]),
  ]);

  const cur = curRows[0] ?? {};
  const totalOrders = Number(cur.active_orders ?? 0);
  const completedOrders = Number(cur.completed_orders ?? 0);
  const pendingOrders = Number(cur.pending_orders ?? 0);
  const totalUnits = Number(cur.total_units ?? 0);
  const totalRevenue = Number(cur.total_revenue ?? 0);
  const averageOrderValue =
    totalOrders > 0 ? Math.round((totalRevenue / totalOrders) * 100) / 100 : 0;

  const previousRevenueRaw = Number(prevRows[0]?.prev_revenue ?? 0);
  const previousRevenue = Number.isFinite(previousRevenueRaw) ? previousRevenueRaw : 0;
  const revenueChangePct =
    previousRevenue > 0
      ? Math.round(((totalRevenue - previousRevenue) / previousRevenue) * 1000) / 10
      : null;

  const { forecastRevenue, forecastBasis } = computePeriodForecast({
    totalRevenue,
    previousRevenue,
    periodLabel: w.periodLabel,
    elapsedDays: w.elapsedDays,
    totalDays: w.totalDays,
    isClosedPeriod: w.isClosedPeriod,
  });

  return {
    orgId,
    period,
    periodLabel: w.periodLabel,
    startDate: w.startDate,
    endDate: w.endDate,
    totalOrders,
    completedOrders,
    pendingOrders,
    totalUnits,
    totalRevenue,
    averageOrderValue,
    previousRevenue,
    revenueChangePct,
    forecastRevenue,
    forecastBasis,
    topProduct: prodRows[0]
      ? { name: String(prodRows[0].product_name), revenue: Number(prodRows[0].revenue ?? 0) }
      : null,
    topCustomer: custRows[0]
      ? { name: String(custRows[0].customer_name), revenue: Number(custRows[0].revenue ?? 0) }
      : null,
  };
}

/**
 * Summarizes recent Workflow sales report runs for the caller's company under RLS.
 */
export async function getWorkflowReportStats(
  runSql: SqlRunner,
  orgId: string
): Promise<{
  activeCount: number;
  awaitingApprovalCount: number;
  latestRunId: string | null;
  latestStatus: string | null;
}> {
  const sql = `SELECT
        COUNT(*) FILTER (WHERE status IN ('queued', 'running', 'input_required', 'awaiting_approval'))::int AS active_count,
        COUNT(*) FILTER (WHERE status = 'awaiting_approval')::int AS awaiting_count,
        (SELECT r2.run_id FROM public.reports r2 WHERE r2.org_id = $1 ORDER BY r2.created_at DESC LIMIT 1) AS latest_run_id,
        (SELECT r2.status FROM public.reports r2 WHERE r2.org_id = $1 ORDER BY r2.created_at DESC LIMIT 1) AS latest_status
     FROM public.reports
     WHERE org_id = $1`;
  assertQueryIncludesOrgFilter(sql, "getWorkflowReportStats");

  const rows = await runSql(sql, [orgId]);
  const r = rows[0] ?? {};
  return {
    activeCount: Number(r.active_count ?? 0),
    awaitingApprovalCount: Number(r.awaiting_count ?? 0),
    latestRunId: r.latest_run_id ? String(r.latest_run_id) : null,
    latestStatus: r.latest_status ? String(r.latest_status) : null,
  };
}

export type PlanId = "free" | "pro" | "team";
export type SubscriptionStatus =
  | "active"
  | "trialing"
  | "past_due"
  | "incomplete"
  | "incomplete_expired"
  | "unpaid"
  | "canceled"
  | "paused";

export const INACTIVE_SUBSCRIPTION_STATUSES = new Set<SubscriptionStatus>([
  "canceled",
  "unpaid",
  "incomplete_expired",
  "paused",
]);

/**
 * Resolves the effective plan limits strictly from verified subscription status:
 * - Only `active` and `trialing` receive paid Pro/Team limits.
 * - `past_due` enters a restricted grace tier capped at Free limits (40/5/5, no multi-year reports).
 * - `incomplete` keeps Free limits while async payment settles.
 * - `canceled`, `unpaid`, `incomplete_expired`, and `paused` block metered usage completely.
 */
export function resolveEffectiveBillingLimits(subscription: CompanySubscriptionRecord): {
  entitled: boolean;
  effectivePlanId: PlanId;
  limits: { toolCalls: number; reports: number; imports: number; allowMultiYearReports: boolean };
} {
  if (INACTIVE_SUBSCRIPTION_STATUSES.has(subscription.status)) {
    return {
      entitled: false,
      effectivePlanId: "free",
      limits: {
        toolCalls: DEFAULT_BILLING_PLANS.free.monthlyToolCallsLimit,
        reports: DEFAULT_BILLING_PLANS.free.monthlyReportsLimit,
        imports: DEFAULT_BILLING_PLANS.free.monthlyImportsLimit,
        allowMultiYearReports: false,
      },
    };
  }
  if (subscription.status === "past_due" || subscription.status === "incomplete") {
    return {
      entitled: true,
      effectivePlanId: "free",
      limits: {
        toolCalls: DEFAULT_BILLING_PLANS.free.monthlyToolCallsLimit,
        reports: DEFAULT_BILLING_PLANS.free.monthlyReportsLimit,
        imports: DEFAULT_BILLING_PLANS.free.monthlyImportsLimit,
        allowMultiYearReports: false,
      },
    };
  }
  return {
    entitled: true,
    effectivePlanId: subscription.planId,
    limits: {
      toolCalls: subscription.monthlyToolCallsLimit,
      reports: subscription.monthlyReportsLimit,
      imports: subscription.monthlyImportsLimit,
      allowMultiYearReports: subscription.allowMultiYearReports,
    },
  };
}

export interface BillingPlanRecord {
  planId: PlanId;
  displayName: string;
  priceCents: number;
  currency: string;
  monthlyToolCallsLimit: number;
  monthlyReportsLimit: number;
  monthlyImportsLimit: number;
  allowMultiYearReports: boolean;
  stripeLookupKey: string | null;
}

export interface CompanySubscriptionRecord extends BillingPlanRecord {
  orgId: string;
  status: SubscriptionStatus;
  stripeCustomerId: string | null;
  stripeSubscriptionId: string | null;
  lastStripeEventCreated: number;
  lastStripeEventId: string | null;
  updatedAt: string;
}

export const DEFAULT_BILLING_PLANS: Record<PlanId, BillingPlanRecord> = {
  free: {
    planId: "free",
    displayName: "Starter Free",
    priceCents: 0,
    currency: "usd",
    monthlyToolCallsLimit: 40,
    monthlyReportsLimit: 5,
    monthlyImportsLimit: 5,
    allowMultiYearReports: false,
    stripeLookupKey: "stockroom_free_monthly",
  },
  pro: {
    planId: "pro",
    displayName: "Growth Pro",
    priceCents: 2900,
    currency: "usd",
    monthlyToolCallsLimit: 2000,
    monthlyReportsLimit: 50,
    monthlyImportsLimit: 30,
    allowMultiYearReports: true,
    stripeLookupKey: "stockroom_pro_monthly",
  },
  team: {
    planId: "team",
    displayName: "Scale Team",
    priceCents: 9900,
    currency: "usd",
    monthlyToolCallsLimit: 10000,
    monthlyReportsLimit: 250,
    monthlyImportsLimit: 200,
    allowMultiYearReports: true,
    stripeLookupKey: "stockroom_team_monthly",
  },
};

function mapPlanRow(r: Record<string, unknown>): BillingPlanRecord {
  const planId = String(r.plan_id ?? "free") as PlanId;
  const fallback = DEFAULT_BILLING_PLANS[planId] ?? DEFAULT_BILLING_PLANS.free;
  return {
    planId,
    displayName: String(r.display_name ?? fallback.displayName),
    priceCents: Number(r.price_cents ?? fallback.priceCents),
    currency: String(r.currency ?? "usd"),
    monthlyToolCallsLimit: Number(r.monthly_tool_calls_limit ?? fallback.monthlyToolCallsLimit),
    monthlyReportsLimit: Number(r.monthly_reports_limit ?? fallback.monthlyReportsLimit),
    monthlyImportsLimit: Number(r.monthly_imports_limit ?? fallback.monthlyImportsLimit),
    allowMultiYearReports: Boolean(r.allow_multi_year_reports ?? fallback.allowMultiYearReports),
    stripeLookupKey: r.stripe_lookup_key ? String(r.stripe_lookup_key) : null,
  };
}

/**
 * Lists all active Stockroom subscription plans from Neon `public.billing_plans`.
 */
export async function listBillingPlans(runSql: SqlRunner): Promise<BillingPlanRecord[]> {
  try {
    const rows = await runSql(
      `SELECT plan_id, display_name, price_cents, currency, monthly_tool_calls_limit,
              monthly_reports_limit, monthly_imports_limit, allow_multi_year_reports, stripe_lookup_key
       FROM public.billing_plans
       WHERE is_active = TRUE
       ORDER BY price_cents ASC`
    );
    if (rows.length > 0) return rows.map(mapPlanRow);
  } catch {
    // Fallback to static catalog if migration 017 hasn't run in an isolated test
  }
  return [DEFAULT_BILLING_PLANS.free, DEFAULT_BILLING_PLANS.pro, DEFAULT_BILLING_PLANS.team];
}

/**
 * Fetches the active company's subscription & limits under Forced RLS (`org_id = $1`).
 * Ensures newly onboarded companies default safely to the Free plan.
 */
export async function getCompanySubscription(
  runSql: SqlRunner,
  orgId: string
): Promise<CompanySubscriptionRecord> {
  const sql = `SELECT s.org_id, s.plan_id, s.status, s.stripe_customer_id, s.stripe_subscription_id,
                      s.last_stripe_event_created, s.last_stripe_event_id, s.updated_at::text AS updated_at,
                      p.display_name, p.price_cents, p.currency, p.monthly_tool_calls_limit,
                      p.monthly_reports_limit, p.monthly_imports_limit, p.allow_multi_year_reports,
                      p.stripe_lookup_key
               FROM public.company_subscriptions s
               JOIN public.billing_plans p ON p.plan_id = s.plan_id
               WHERE s.org_id = $1
               LIMIT 1`;
  assertQueryIncludesOrgFilter(sql, "getCompanySubscription");

  let rows = await runSql(sql, [orgId]);
  if (rows.length === 0) {
    const seedSql = `INSERT INTO public.company_subscriptions (org_id, plan_id, status)
                     VALUES ($1, 'free', 'active')
                     ON CONFLICT (org_id) DO NOTHING`;
    assertQueryIncludesOrgFilter(seedSql, "getCompanySubscription.seedFree");
    await runSql(seedSql, [orgId]);
    rows = await runSql(sql, [orgId]);
  }

  if (rows.length === 0) {
    return {
      orgId,
      ...DEFAULT_BILLING_PLANS.free,
      status: "active",
      stripeCustomerId: null,
      stripeSubscriptionId: null,
      lastStripeEventCreated: 0,
      lastStripeEventId: null,
      updatedAt: new Date().toISOString(),
    };
  }

  const r = rows[0];
  const plan = mapPlanRow(r);
  return {
    orgId: String(r.org_id),
    ...plan,
    status: String(r.status ?? "active") as SubscriptionStatus,
    stripeCustomerId: r.stripe_customer_id ? String(r.stripe_customer_id) : null,
    stripeSubscriptionId: r.stripe_subscription_id ? String(r.stripe_subscription_id) : null,
    lastStripeEventCreated: Number(r.last_stripe_event_created ?? 0),
    lastStripeEventId: r.last_stripe_event_id ? String(r.last_stripe_event_id) : null,
    updatedAt: String(r.updated_at ?? new Date().toISOString()),
  };
}

export const BILLING_PLAN_CACHE_TTL_SECONDS = 60;

/**
 * Reads the company's subscription & limits using Workers KV cache (60s TTL, org:<orgId>:billing_plan)
 * invalidated immediately whenever a Stripe webhook changes the plan.
 */
export async function getCachedCompanySubscription(
  env: DbEnv & { TENANT_KV?: KVNamespace },
  ctx: Pick<TenantContext, "orgId" | "tier">,
  runnerOverride?: SqlRunner
): Promise<CompanySubscriptionRecord> {
  const cacheKey = tenantKey(ctx, "billing_plan");
  if (env.TENANT_KV && !runnerOverride) {
    const cached = await env.TENANT_KV.get(cacheKey);
    if (cached) {
      try {
        return JSON.parse(cached) as CompanySubscriptionRecord;
      } catch {
        // Fall through to Neon source of truth
      }
    }
  }

  const record = await forTenant(
    env,
    ctx,
    (tx) => getCompanySubscription(tx, ctx.orgId),
    runnerOverride
  );

  if (env.TENANT_KV && !runnerOverride) {
    await env.TENANT_KV.put(cacheKey, JSON.stringify(record), {
      expirationTtl: BILLING_PLAN_CACHE_TTL_SECONDS,
    });
  }

  return record;
}

export async function invalidateCompanySubscriptionCache(
  env: { TENANT_KV?: KVNamespace },
  orgId: string
): Promise<void> {
  if (env.TENANT_KV) {
    await env.TENANT_KV.delete(tenantKey({ orgId }, "billing_plan"));
  }
}

/**
 * Records a server-created Stripe Checkout session ID against the caller's company under Forced RLS.
 */
export async function recordCheckoutSession(
  runSql: SqlRunner,
  params: {
    orgId: string;
    sessionId: string;
    targetPlanId: PlanId;
    createdByUserId: string;
    checkoutUrl: string;
  }
): Promise<void> {
  const sql = `INSERT INTO public.checkout_sessions (
                 org_id, session_id, target_plan_id, created_by_user_id, checkout_url, status
               )
               VALUES ($1, $2, $3, $4, $5, 'open')
               ON CONFLICT (org_id, session_id) DO UPDATE SET
                 target_plan_id = EXCLUDED.target_plan_id,
                 checkout_url = EXCLUDED.checkout_url`;
  assertQueryIncludesOrgFilter(sql, "recordCheckoutSession");
  await runSql(sql, [
    params.orgId,
    params.sessionId,
    params.targetPlanId,
    params.createdByUserId,
    params.checkoutUrl,
  ]);
}

async function runNarrowUnscopedLookup(
  env: DbEnv,
  sql: string,
  params: unknown[],
  runnerOverride?: SqlRunner
): Promise<Record<string, unknown>[]> {
  if (runnerOverride) {
    return runnerOverride(sql, params);
  }
  const candidates = [env.HYPERDRIVE?.connectionString ?? env.DATABASE_URL];
  const entConn = env.HYPERDRIVE_ENTERPRISE?.connectionString ?? env.ENTERPRISE_DATABASE_URL;
  if (entConn && entConn !== candidates[0]) {
    candidates.push(entConn);
  }
  for (const connStr of candidates) {
    if (!connStr) continue;
    const client = new Client({ connectionString: connStr });
    client.on("error", () => {});
    try {
      await client.connect();
      await client.query("BEGIN");
      const res = await client.query(sql, params);
      await client.query("COMMIT");
      if (res.rows.length > 0) {
        return res.rows as Record<string, unknown>[];
      }
    } catch {
      await client.query("ROLLBACK").catch(() => {});
    } finally {
      await client.end().catch(() => {});
    }
  }
  return [];
}

/**
 * Narrow webhook lookup (no signed-in user): calls SECURITY DEFINER `lookup_org_for_checkout_session`
 * which returns ONLY `(org_id, target_plan_id)` for a matching Checkout session ID.
 * Never trusts Stripe metadata.
 */
export async function lookupOrgForCheckoutSession(
  env: DbEnv,
  sessionId: string,
  runnerOverride?: SqlRunner
): Promise<{ orgId: string; targetPlanId: PlanId } | null> {
  const rows = await runNarrowUnscopedLookup(
    env,
    "SELECT org_id, target_plan_id FROM public.lookup_org_for_checkout_session($1)",
    [sessionId],
    runnerOverride
  );
  if (rows.length === 0) return null;
  return {
    orgId: String(rows[0].org_id),
    targetPlanId: String(rows[0].target_plan_id) as PlanId,
  };
}

/**
 * Narrow webhook lookup (no signed-in user): calls SECURITY DEFINER `lookup_org_for_stripe_subscription`
 * returning ONLY `(org_id, plan_id)` for a matching `stripe_subscription_id`.
 */
export async function lookupOrgForStripeSubscription(
  env: DbEnv,
  subscriptionId: string,
  runnerOverride?: SqlRunner
): Promise<{ orgId: string; planId: PlanId } | null> {
  const rows = await runNarrowUnscopedLookup(
    env,
    "SELECT org_id, plan_id FROM public.lookup_org_for_stripe_subscription($1)",
    [subscriptionId],
    runnerOverride
  );
  if (rows.length === 0) return null;
  return {
    orgId: String(rows[0].org_id),
    planId: String(rows[0].plan_id) as PlanId,
  };
}

/**
 * Applies a verified Stripe webhook plan update inside `forTenant(resolvedOrgId)` (Step 6 helper):
 * - Idempotently stores `(org_id, stripe_event_id)` so repeated delivery changes nothing
 * - Enforces monotonic `stripe_created >= last_stripe_event_created` so older out-of-order events are ignored
 */
export async function applyStripeWebhookPlanUpdate(
  runSql: SqlRunner,
  params: {
    orgId: string;
    stripeEventId: string;
    eventType: string;
    stripeCreated: number;
    planId: PlanId;
    status: SubscriptionStatus;
    sessionId?: string | null;
    sessionStatus?: "completed" | "expired" | "canceled";
    stripeCustomerId?: string | null;
    stripeSubscriptionId?: string | null;
  }
): Promise<{
  applied: boolean;
  reason: "applied" | "duplicate_event" | "stale_event";
  planId: PlanId;
  status: SubscriptionStatus;
}> {
  const dedupSql = `INSERT INTO public.stripe_webhook_events (
                      org_id, stripe_event_id, event_type, stripe_created
                    )
                    VALUES ($1, $2, $3, $4)
                    ON CONFLICT (org_id, stripe_event_id) DO NOTHING
                    RETURNING stripe_event_id`;
  assertQueryIncludesOrgFilter(dedupSql, "applyStripeWebhook.dedup");
  const inserted = await runSql(dedupSql, [
    params.orgId,
    params.stripeEventId,
    params.eventType,
    params.stripeCreated,
  ]);
  if (inserted.length === 0) {
    const current = await getCompanySubscription(runSql, params.orgId);
    return {
      applied: false,
      reason: "duplicate_event",
      planId: current.planId,
      status: current.status,
    };
  }

  // Atomic conditional upsert (row-locked inside transaction): prevents concurrent out-of-order
  // overwrite and enforces deterministic same-second tie-breaking by (stripe_created, stripe_event_id).
  const updateSubSql = `INSERT INTO public.company_subscriptions (
                          org_id, plan_id, status, stripe_customer_id, stripe_subscription_id,
                          last_stripe_event_created, last_stripe_event_id, updated_at
                        )
                        VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())
                        ON CONFLICT (org_id) DO UPDATE SET
                          plan_id = EXCLUDED.plan_id,
                          status = EXCLUDED.status,
                          stripe_customer_id = COALESCE(EXCLUDED.stripe_customer_id, public.company_subscriptions.stripe_customer_id),
                          stripe_subscription_id = COALESCE(EXCLUDED.stripe_subscription_id, public.company_subscriptions.stripe_subscription_id),
                          last_stripe_event_created = EXCLUDED.last_stripe_event_created,
                          last_stripe_event_id = EXCLUDED.last_stripe_event_id,
                          updated_at = NOW()
                        WHERE public.company_subscriptions.last_stripe_event_created < EXCLUDED.last_stripe_event_created
                           OR (
                             public.company_subscriptions.last_stripe_event_created = EXCLUDED.last_stripe_event_created
                             AND COALESCE(public.company_subscriptions.last_stripe_event_id, '') < EXCLUDED.last_stripe_event_id
                           )
                        RETURNING org_id, plan_id, status`;
  assertQueryIncludesOrgFilter(updateSubSql, "applyStripeWebhook.atomicUpsertSub");
  const updatedRows = await runSql(updateSubSql, [
    params.orgId,
    params.planId,
    params.status,
    params.stripeCustomerId ?? null,
    params.stripeSubscriptionId ?? null,
    params.stripeCreated,
    params.stripeEventId,
  ]);

  if (updatedRows.length === 0) {
    const current = await getCompanySubscription(runSql, params.orgId);
    return {
      applied: false,
      reason: "stale_event",
      planId: current.planId,
      status: current.status,
    };
  }

  if (params.sessionId) {
    const nextSessStatus = params.sessionStatus ?? "completed";
    const closeSessSql = `UPDATE public.checkout_sessions
                          SET status = $3,
                              completed_at = CASE WHEN $3 = 'completed' THEN NOW() ELSE completed_at END
                          WHERE org_id = $1 AND session_id = $2`;
    assertQueryIncludesOrgFilter(closeSessSql, "applyStripeWebhook.closeSession");
    await runSql(closeSessSql, [params.orgId, params.sessionId, nextSessStatus]);
  }

  return {
    applied: true,
    reason: "applied",
    planId: params.planId,
    status: params.status,
  };
}
