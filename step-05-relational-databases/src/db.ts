import { Client } from "pg";

export type SqlRunner = (query: string, params?: unknown[]) => Promise<Record<string, unknown>[]>;

/**
 * Opens a per-invocation node-postgres Client with an attached error listener,
 * runs the provided callback against Neon Postgres, and closes the client cleanly.
 */
export async function withNeonRunner<T>(
  databaseUrl: string,
  fn: (runSql: SqlRunner) => Promise<T>
): Promise<T> {
  const client = new Client({ connectionString: databaseUrl });
  client.on("error", (err) => {
    console.error("Neon pg client error:", err);
  });

  await client.connect();
  try {
    const runSql: SqlRunner = async (query: string, params: unknown[] = []) => {
      const result = await client.query(query, params);
      return result.rows as Record<string, unknown>[];
    };
    return await fn(runSql);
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

/**
 * Fixed, parameterized SQL queries for each of the 10 named business questions.
 * Every query is strictly scoped to $1 (org_id from the verified OAuth token).
 * The model never writes or passes SQL.
 */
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

/**
 * Compares staging.flat_sales against the normalized 3NF tables for the caller's org_id,
 * demonstrating why flat spreadsheets cause update, aggregation, and 1NF anomalies.
 */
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
          "In staging.flat_sales, customer_city is repeated on every order line (violating 3NF). Updating one row or mistyping a row gave 'Karachi Foods' two different cities ('Karachi' and 'Lahore'). In the normalized 3NF schema, city lives in one place: public.customers.",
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
          "In staging.flat_sales, multi-product rows like 'Basmati Rice 5kg, Green Tea 500g' store only one quantity and one unit_price for multiple items, distorting total revenue. Splitting into atomic 3NF order_items produces exact line-level totals.",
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
          "Rows with comma-separated products violate 1NF (non-atomic cells), making per-product SQL joins impossible. Normalizing to order_items gives each product its own row and foreign key.",
      };
    }
  }
}
