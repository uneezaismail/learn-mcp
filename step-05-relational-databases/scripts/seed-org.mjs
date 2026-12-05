import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "pg";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

function loadDatabaseUrl() {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  const devVarsPath = path.join(rootDir, ".dev.vars");
  if (fs.existsSync(devVarsPath)) {
    const content = fs.readFileSync(devVarsPath, "utf8");
    for (const line of content.split(/\r?\n/)) {
      const match = /^DATABASE_URL=(.+)$/.exec(line.trim());
      if (match) return match[1].trim().replace(/^["']|["']$/g, "");
    }
  }
  throw new Error("DATABASE_URL not found in environment or .dev.vars");
}

async function main() {
  // Default matches Uneeza's org in learn-mcp-step-05-auth; pass a custom org_id as argv[2] if needed.
  const targetOrgId = process.argv[2] || "org_f2913736da894e90";
  const sourceOrgId = "org_demo_stockroom";

  const client = new Client({ connectionString: loadDatabaseUrl() });
  client.on("error", (err) => {
    console.error("Postgres client error:", err);
  });

  await client.connect();
  try {
    await client.query("BEGIN");

    await client.query("DELETE FROM staging.flat_sales WHERE org_id = $1", [targetOrgId]);
    await client.query(
      `INSERT INTO staging.flat_sales (
        org_id, order_id, order_date, status,
        customer_name, customer_email, customer_city,
        products_text, category_name, quantity, unit_price
      )
      SELECT $1, order_id, order_date, status,
             customer_name, customer_email, customer_city,
             products_text, category_name, quantity, unit_price
      FROM staging.flat_sales
      WHERE org_id = $2`,
      [targetOrgId, sourceOrgId]
    );

    await client.query(
      `INSERT INTO public.categories (org_id, category_id, name)
       SELECT $1, category_id, name FROM public.categories WHERE org_id = $2
       ON CONFLICT (org_id, category_id) DO NOTHING`,
      [targetOrgId, sourceOrgId]
    );

    await client.query(
      `INSERT INTO public.customers (org_id, customer_id, name, email, city)
       SELECT $1, customer_id, name, email, city FROM public.customers WHERE org_id = $2
       ON CONFLICT (org_id, customer_id) DO NOTHING`,
      [targetOrgId, sourceOrgId]
    );

    await client.query(
      `INSERT INTO public.products (org_id, product_id, category_id, name, catalog_price)
       SELECT $1, product_id, category_id, name, catalog_price FROM public.products WHERE org_id = $2
       ON CONFLICT (org_id, product_id) DO NOTHING`,
      [targetOrgId, sourceOrgId]
    );

    await client.query(
      `INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
       SELECT $1, order_id, customer_id, order_date, status FROM public.orders WHERE org_id = $2
       ON CONFLICT (org_id, order_id) DO NOTHING`,
      [targetOrgId, sourceOrgId]
    );

    await client.query(
      `INSERT INTO public.order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
       SELECT $1, order_id, line_no, product_id, quantity, unit_price FROM public.order_items WHERE org_id = $2
       ON CONFLICT (org_id, order_id, line_no) DO NOTHING`,
      [targetOrgId, sourceOrgId]
    );

    await client.query("COMMIT");
    console.log(`Seeded 3NF sales data + staging.flat_sales for company '${targetOrgId}'`);
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    await client.end().catch(() => {});
  }
}

main().catch((err) => {
  console.error("Seed failed:", err);
  process.exit(1);
});
