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

async function assumeAppConnector(client) {
  await client.query(`
    DO $$
    BEGIN
      IF current_user <> 'app_connector' THEN
        EXECUTE format('GRANT app_connector TO %I', current_user);
      END IF;
    END
    $$;
  `);
  await client.query("SET LOCAL ROLE app_connector");
}

async function verifyDatabase(label, connectionString) {
  console.log(`\n=== Verifying RLS on ${label} ===`);
  const client = new Client({ connectionString });
  client.on("error", (err) => console.error(`Postgres client error (${label}):`, err));

  const tables = [
    "categories",
    "customers",
    "products",
    "orders",
    "order_items",
    "company_settings",
    "company_playbooks",
    "policy_documents",
    "policy_passages",
    "imports",
    "import_row_results",
    "reports",
    "event_outbox",
    "event_subscribers",
    "event_deliveries",
    "audit_logs",
    "company_subscriptions",
    "checkout_sessions",
    "stripe_webhook_events",
  ];

  await client.connect();
  try {
    const roleRes = await client.query(
      "SELECT rolname, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = 'app_connector'"
    );
    if (roleRes.rows.length === 0 || roleRes.rows[0].rolsuper || roleRes.rows[0].rolbypassrls) {
      throw new Error(`app_connector role missing or has BYPASSRLS on ${label}`);
    }

    const rlsRes = await client.query(
      `SELECT relname, relrowsecurity, relforcerowsecurity
       FROM pg_class
       WHERE relnamespace = 'public'::regnamespace
         AND relname = ANY($1::text[])`,
      [tables]
    );
    if (rlsRes.rows.length !== tables.length) {
      throw new Error(
        `Expected ${tables.length} RLS tables, found ${rlsRes.rows.length} on ${label}`
      );
    }
    for (const row of rlsRes.rows) {
      if (!row.relrowsecurity || !row.relforcerowsecurity) {
        throw new Error(`Table ${row.relname} missing ENABLE/FORCE RLS on ${label}`);
      }
    }

    for (const settingVal of [null, ""]) {
      await client.query("BEGIN");
      await assumeAppConnector(client);
      if (settingVal !== null) {
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [settingVal]);
      }
      for (const t of tables) {
        const res = await client.query(`SELECT COUNT(*)::int AS cnt FROM public.${t}`);
        if (res.rows[0].cnt !== 0) {
          throw new Error(`FAIL-CLOSED VIOLATION on ${t} (${label})`);
        }
      }
      await client.query("ROLLBACK");
    }

    await client.query("BEGIN");
    await assumeAppConnector(client);
    await client.query("SELECT set_config('app.tenant_id', $1, true)", ["org_attacker_b"]);
    for (const t of tables) {
      const res = await client.query(`SELECT COUNT(*)::int AS cnt FROM public.${t}`);
      if (res.rows[0].cnt !== 0) {
        throw new Error(`CROSS-TENANT LEAK on ${t} (${label})`);
      }
    }
    await client.query("ROLLBACK");
    console.log(
      `Passed all ${tables.length}-table RLS checks as app_connector (including billing tables, audit_logs, event_outbox, reports & company_playbooks) on ${label}.`
    );
  } finally {
    await client.end().catch(() => {});
  }
}

async function main() {
  const envLabel = process.env.RLS_ENV_LABEL || "configured";
  const sharedUrl = loadEnvVar("DATABASE_URL");
  if (!sharedUrl) {
    throw new Error("DATABASE_URL not found in environment or .dev.vars");
  }
  await verifyDatabase(`shared (${envLabel})`, sharedUrl);

  const entUrl = loadEnvVar("ENTERPRISE_DATABASE_URL");
  if (!entUrl) {
    throw new Error("ENTERPRISE_DATABASE_URL not found in environment or .dev.vars");
  }
  if (entUrl === sharedUrl) {
    throw new Error("ENTERPRISE_DATABASE_URL must point to a distinct database from DATABASE_URL");
  }
  await verifyDatabase(`enterprise (${envLabel})`, entUrl);
}

main().catch((err) => {
  console.error("RLS verification failed:", err);
  process.exit(1);
});


