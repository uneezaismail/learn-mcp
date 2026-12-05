import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "pg";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

function loadEnvVar(name) {
  if (process.env[name]) return process.env[name];
  const devVarsPath = path.join(rootDir, ".dev.vars");
  if (fs.existsSync(devVarsPath)) {
    const content = fs.readFileSync(devVarsPath, "utf8");
    for (const line of content.split(/\r?\n/)) {
      const match = new RegExp(`^${name}=(.+)$`).exec(line.trim());
      if (match) return match[1].trim().replace(/^["']|["']$/g, "");
    }
  }
  return undefined;
}

async function main() {
  const targetOrgId = process.argv[2] || "org_7c3fc369f92f4a4b";
  const dbEnvKey = process.argv[3] === "enterprise" ? "ENTERPRISE_DATABASE_URL" : "DATABASE_URL";
  const connectionString = loadEnvVar(dbEnvKey);
  if (!connectionString) {
    throw new Error(`${dbEnvKey} not found in environment or .dev.vars`);
  }

  const sourceOrgId = "org_demo_stockroom";
  const client = new Client({ connectionString });
  client.on("error", (err) => {
    console.error("Postgres client error:", err);
  });

  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [sourceOrgId]);
    const flatRows = (await client.query("SELECT * FROM staging.flat_sales WHERE org_id = $1", [sourceOrgId])).rows;
    const catRows = (await client.query("SELECT category_id, name FROM public.categories WHERE org_id = $1", [sourceOrgId])).rows;
    const custRows = (await client.query("SELECT customer_id, name, email, city FROM public.customers WHERE org_id = $1", [sourceOrgId])).rows;
    const prodRows = (await client.query("SELECT product_id, category_id, name, catalog_price FROM public.products WHERE org_id = $1", [sourceOrgId])).rows;
    const ordRows = (await client.query("SELECT order_id, customer_id, order_date, status FROM public.orders WHERE org_id = $1", [sourceOrgId])).rows;
    const itemRows = (await client.query("SELECT order_id, line_no, product_id, quantity, unit_price FROM public.order_items WHERE org_id = $1", [sourceOrgId])).rows;
    await client.query("COMMIT");

    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [targetOrgId]);

    await client.query("DELETE FROM staging.flat_sales WHERE org_id = $1", [targetOrgId]);
    for (const r of flatRows) {
      await client.query(
        `INSERT INTO staging.flat_sales (
          org_id, order_id, order_date, status,
          customer_name, customer_email, customer_city,
          products_text, category_name, quantity, unit_price
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [targetOrgId, r.order_id, r.order_date, r.status, r.customer_name, r.customer_email, r.customer_city, r.products_text, r.category_name, r.quantity, r.unit_price]
      );
    }

    for (const r of catRows) {
      await client.query(
        `INSERT INTO public.categories (org_id, category_id, name) VALUES ($1, $2, $3)
         ON CONFLICT (org_id, category_id) DO NOTHING`,
        [targetOrgId, r.category_id, r.name]
      );
    }
    for (const r of custRows) {
      await client.query(
        `INSERT INTO public.customers (org_id, customer_id, name, email, city) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (org_id, customer_id) DO NOTHING`,
        [targetOrgId, r.customer_id, r.name, r.email, r.city]
      );
    }
    for (const r of prodRows) {
      await client.query(
        `INSERT INTO public.products (org_id, product_id, category_id, name, catalog_price) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (org_id, product_id) DO NOTHING`,
        [targetOrgId, r.product_id, r.category_id, r.name, r.catalog_price]
      );
    }
    for (const r of ordRows) {
      await client.query(
        `INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (org_id, order_id) DO NOTHING`,
        [targetOrgId, r.order_id, r.customer_id, r.order_date, r.status]
      );
    }
    for (const r of itemRows) {
      await client.query(
        `INSERT INTO public.order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (org_id, order_id, line_no) DO NOTHING`,
        [targetOrgId, r.order_id, r.line_no, r.product_id, r.quantity, r.unit_price]
      );
    }

    await client.query(
      `INSERT INTO public.company_settings (org_id, currency, fiscal_year_start_month, sales_threshold)
       VALUES ($1, 'PKR', 7, 1000.00) ON CONFLICT (org_id) DO NOTHING`,
      [targetOrgId]
    );

    await client.query("COMMIT");
    console.log(`Seeded 3NF sales data for '${targetOrgId}' via ${dbEnvKey}`);
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    await client.end().catch(() => {});
  }
}

main().catch((err) => {
  console.error("Seed failed:", err);
  process.exit(1);
});
