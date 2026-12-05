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
  throw new Error("DATABASE_URL not found");
}

async function main() {
  const client = new Client({ connectionString: loadDatabaseUrl() });
  client.on("error", (err) => {
    console.error("Postgres client error:", err);
  });

  const tables = ["categories", "customers", "products", "orders", "order_items"];

  await client.connect();
  try {
    const roleRes = await client.query(
      "SELECT rolname, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = 'app_connector'"
    );
    if (roleRes.rows.length === 0 || roleRes.rows[0].rolsuper || roleRes.rows[0].rolbypassrls) {
      throw new Error("app_connector role missing or has excessive privileges!");
    }
    console.log("0a. Role check passed: app_connector has rolsuper=false, rolbypassrls=false.");

    const rlsRes = await client.query(
      `SELECT relname, relrowsecurity, relforcerowsecurity
       FROM pg_class
       WHERE relnamespace = 'public'::regnamespace
         AND relname = ANY($1::text[])`,
      [tables]
    );
    for (const row of rlsRes.rows) {
      if (!row.relrowsecurity || !row.relforcerowsecurity) {
        throw new Error(`Table ${row.relname} missing ENABLE or FORCE ROW LEVEL SECURITY!`);
      }
    }
    console.log("0b. All 5 business tables have ENABLE + FORCE ROW LEVEL SECURITY.");

    await client.query("BEGIN");
    for (const t of tables) {
      const res = await client.query(`SELECT COUNT(*)::int AS cnt FROM public.${t}`);
      if (res.rows[0].cnt !== 0) {
        throw new Error(`FAIL-CLOSED VIOLATION on ${t}: saw ${res.rows[0].cnt} rows without tenant!`);
      }
    }
    await client.query("ROLLBACK");
    console.log("1. Fail-closed check passed: 0 rows visible when app.tenant_id is unset.");

    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", ["org_attacker_b"]);
    for (const t of tables) {
      const res = await client.query(`SELECT COUNT(*)::int AS cnt FROM public.${t}`);
      if (res.rows[0].cnt !== 0) {
        throw new Error(`CROSS-TENANT LEAK on ${t}: org_attacker_b saw ${res.rows[0].cnt} rows!`);
      }
    }
    await client.query("ROLLBACK");
    console.log("2. Data Matrix (missing WHERE) caught by RLS across all 5 tables.");

    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", ["org_attacker_b"]);
    let blockedWrite = false;
    try {
      await client.query(
        "INSERT INTO public.categories (org_id, category_id, name) VALUES ('org_demo_stockroom', 'cat_evil', 'Evil')"
      );
    } catch (err) {
      if (String(err).includes("row-level security policy")) {
        blockedWrite = true;
      }
    }
    await client.query("ROLLBACK");
    if (!blockedWrite) {
      throw new Error("WITH CHECK failed to block cross-tenant INSERT!");
    }
    console.log("3. Data Matrix (cross-tenant INSERT) caught by RLS WITH CHECK.");

    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", ["org_demo_stockroom"]);
    const res = await client.query("SELECT COUNT(*)::int AS cnt FROM public.orders");
    await client.query("ROLLBACK");
    if (res.rows[0].cnt < 1) {
      throw new Error("Expected org_demo_stockroom to see its own orders!");
    }
    console.log(`4. Legitimate tenant read passed: org_demo_stockroom saw ${res.rows[0].cnt} orders.`);
  } finally {
    await client.end().catch(() => {});
  }
}

main().catch((err) => {
  console.error("RLS verification failed:", err);
  process.exit(1);
});
