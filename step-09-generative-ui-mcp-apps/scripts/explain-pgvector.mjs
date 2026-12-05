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
    const m = /^DATABASE_URL=(.+)$/m.exec(content);
    if (m) return m[1].trim().replace(/^["']|["']$/g, "");
  }
  throw new Error("DATABASE_URL not found in env or .dev.vars");
}

async function main() {
  const client = new Client({ connectionString: loadDatabaseUrl() });
  client.on("error", (err) => console.error("Postgres client error:", err));
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', 'org_demo_stockroom', true)");

    const vec = `[${Array(1024).fill(0.01).join(",")}]`;
    const query = `EXPLAIN (ANALYZE, COSTS)
      SELECT p.document_id, p.line_no
      FROM public.policy_passages p
      WHERE p.org_id = 'org_demo_stockroom'
      ORDER BY p.embedding <=> $1::vector
      LIMIT 3`;

    console.log("=== Default PostgreSQL Planner (Small Table) ===");
    const defaultPlan = await client.query(query, [vec]);
    console.log(defaultPlan.rows.map((r) => r["QUERY PLAN"]).join("\n"));

    await client.query("SET LOCAL enable_seqscan = off");
    console.log("\n=== Planner with enable_seqscan = off ===");
    const noSeqPlan = await client.query(query, [vec]);
    console.log(noSeqPlan.rows.map((r) => r["QUERY PLAN"]).join("\n"));

    await client.query("COMMIT");
  } finally {
    await client.end().catch(() => {});
  }
}

main().catch((err) => {
  console.error("EXPLAIN failed:", err);
  process.exit(1);
});
