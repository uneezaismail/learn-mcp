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

async function migrateDatabase(label, connectionString, files, migrationsDir) {
  console.log(`\n=== Migrating ${label} ===`);
  const client = new Client({ connectionString });
  client.on("error", (err) => {
    console.error(`Postgres client error (${label}):`, err);
  });

  await client.connect();
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS public.schema_migrations (
        filename TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    const { rows: appliedRows } = await client.query(
      "SELECT filename FROM public.schema_migrations"
    );
    const applied = new Set(appliedRows.map((r) => r.filename));

    for (const file of files) {
      if (applied.has(file)) {
        console.log(`Skipping already applied (${label}): ${file}`);
        continue;
      }

      const sql = fs.readFileSync(path.join(migrationsDir, file), "utf8");
      console.log(`Applying (${label}): ${file}`);
      await client.query("BEGIN");
      try {
        await client.query("SELECT set_config('app.tenant_id', $1, true)", ["org_demo_stockroom"]);
        await client.query(sql);
        await client.query(
          "INSERT INTO public.schema_migrations (filename) VALUES ($1)",
          [file]
        );
        await client.query("COMMIT");
        console.log(`Applied (${label}): ${file}`);
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      }
    }
  } finally {
    await client.end().catch(() => {});
  }
}

async function main() {
  const sharedUrl = loadEnvVar("DATABASE_URL");
  if (!sharedUrl) {
    throw new Error("DATABASE_URL not found in environment or .dev.vars");
  }
  const enterpriseUrl = loadEnvVar("ENTERPRISE_DATABASE_URL");

  const migrationsDir = path.join(rootDir, "db", "migrations");
  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .sort();

  const targets = [{ label: "shared (step-18)", connectionString: sharedUrl }];
  if (enterpriseUrl && enterpriseUrl !== sharedUrl) {
    targets.push({ label: "enterprise (step-18-enterprise)", connectionString: enterpriseUrl });
  }

  for (const target of targets) {
    await migrateDatabase(target.label, target.connectionString, files, migrationsDir);
  }

  console.log("\nAll tenant databases up to date.");
}

main().catch((err) => {
  console.error("Migration failed:", err);
  process.exit(1);
});


