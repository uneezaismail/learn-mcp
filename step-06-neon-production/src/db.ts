import { Client } from "pg";

export type SqlRunner = (query: string, params?: unknown[]) => Promise<Record<string, unknown>[]>;

export interface DbEnv {
  HYPERDRIVE?: Hyperdrive;
  DATABASE_URL?: string;
}

/**
 * Verifies that a business SQL statement explicitly references an org_id filter.
 * Used by the query check in tests to catch queries that rely solely on RLS
 * (which the Data Matrix alone cannot catch when RLS is enabled).
 */
export function assertQueryIncludesOrgFilter(query: string, label: string): void {
  const normalized = query.toLowerCase();
  const hasOrgPredicate =
    /\borg_id\s*=/.test(normalized) ||
    /\(\s*org_id\s*,/.test(normalized);
  if (!hasOrgPredicate) {
    throw new Error(`Query check failed (${label}): SQL query must explicitly scope by org_id.`);
  }
}

/**
 * Runs a callback inside a single Postgres transaction with `app.tenant_id`
 * scoped strictly to that transaction (`set_config('app.tenant_id', $1, true)`).
 *
 * - In production on Cloudflare Workers, connects via `env.HYPERDRIVE` (pooled, cache OFF,
 *   least-privilege `app_connector` role with NOBYPASSRLS).
 * - Locally or when HYPERDRIVE isn't bound, falls back to `env.DATABASE_URL`.
 * - Attaches an error listener to every `pg.Client` so dropped connections never crash as unhandled errors.
 * - Because `is_local = true`, pooled connections never retain `app.tenant_id` after COMMIT/ROLLBACK.
 */
export async function forTenant<T>(
  env: DbEnv,
  orgId: string,
  fn: (runSql: SqlRunner) => Promise<T>,
  runnerOverride?: SqlRunner
): Promise<T> {
  if (runnerOverride) {
    await runnerOverride("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    return fn(runnerOverride);
  }

  const connectionString = env.HYPERDRIVE?.connectionString ?? env.DATABASE_URL;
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

/**
 * Lists orders with optional filters and keyset cursor pagination (`order_date DESC, order_id DESC`).
 * Cursor format: `<YYYY-MM-DD>|<order_id>`.
 */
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
  items: Array<{ productId: string; quantity: number }>;
}

/**
 * Creates an order and its order_items inside the caller's `forTenant` transaction.
 * Copies each product's current `catalog_price` into `order_items.unit_price`.
 * Produces identical "Not found" errors whether a record is missing or belongs to another company.
 */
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
  items: Array<{ lineNo: number; productId: string; productName: string; quantity: number; unitPrice: number }>;
}> {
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
    `INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
     VALUES ($1, $2, $3, $4::date, $5)`,
    [orgId, orderId, input.customerId, orderDate, status]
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
