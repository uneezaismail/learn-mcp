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
  return null;
}

const { deterministicTestEmbed } = await import("../src/embeddings.ts");
const { STANDARD_COMPANY_POLICIES, STRICT_COMPANY_POLICIES, PRODUCT_CATALOG_SEED } =
  await import("../src/policies-data.ts");

async function embedBatch(texts) {
  const apiToken = loadEnvVar("WORKERS_AI_API_TOKEN");
  const accountId = loadEnvVar("CLOUDFLARE_ACCOUNT_ID");
  const forceTest = loadEnvVar("USE_TEST_EMBEDDER") === "1";

  if (!forceTest && apiToken && accountId) {
    const res = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/@cf/baai/bge-m3`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ text: texts }),
      }
    );
    const json = await res.json();
    if (!res.ok || !json?.result?.data) {
      throw new Error(`Cloudflare AI error: ${JSON.stringify(json)}`);
    }
    for (const v of json.result.data) {
      if (v.length !== 1024) throw new Error(`Expected 1024 dims, got ${v.length}`);
    }
    return json.result.data;
  }

  return texts.map((t) => deterministicTestEmbed(t));
}

async function seedTenant(client, orgId, policies) {
  await client.query("BEGIN");
  try {
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);

    await client.query(
      `INSERT INTO public.categories (org_id, category_id, name) VALUES
       ($1, 'cat_grains', 'Grains & Staples'),
       ($1, 'cat_oils', 'Oils & Ghee'),
       ($1, 'cat_pulses', 'Pulses & Lentils'),
       ($1, 'cat_spices', 'Spices'),
       ($1, 'cat_beverages', 'Beverages'),
       ($1, 'cat_frozen', 'Frozen Foods')
       ON CONFLICT (org_id, category_id) DO NOTHING`,
      [orgId]
    );

    for (const prod of PRODUCT_CATALOG_SEED) {
      const [vec] = await embedBatch([`${prod.name}: ${prod.description}`]);
      await client.query(
        `INSERT INTO public.products (org_id, product_id, category_id, name, catalog_price, description, description_embedding)
         VALUES ($1, $2, $3, $4, $5, $6, $7::vector)
         ON CONFLICT (org_id, product_id) DO UPDATE SET
           description = EXCLUDED.description,
           description_embedding = EXCLUDED.description_embedding`,
        [orgId, prod.productId, prod.categoryId, prod.name, prod.catalogPrice, prod.description, `[${vec.join(",")}]`]
      );
    }

    for (const doc of policies) {
      const vecs = await embedBatch(doc.rules);
      await client.query("DELETE FROM public.policy_documents WHERE org_id = $1 AND document_id = $2", [
        orgId,
        doc.documentId,
      ]);
      await client.query(
        "INSERT INTO public.policy_documents (org_id, document_id, title, updated_at) VALUES ($1, $2, $3, NOW())",
        [orgId, doc.documentId, doc.title]
      );
      for (let i = 0; i < doc.rules.length; i++) {
        await client.query(
          `INSERT INTO public.policy_passages (org_id, document_id, line_no, content, embedding)
           VALUES ($1, $2, $3, $4, $5::vector)`,
          [orgId, doc.documentId, i + 1, doc.rules[i], `[${vecs[i].join(",")}]`]
        );
      }
    }

    await client.query("COMMIT");
    console.log(`Embedded & seeded policies + products for '${orgId}'`);
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  }
}

async function main() {
  for (const [label, envName] of [
    ["shared (step-13)", "DATABASE_URL"],
    ["enterprise (step-13-enterprise)", "ENTERPRISE_DATABASE_URL"],
  ]) {
    const dbUrl = loadEnvVar(envName);
    if (!dbUrl) {
      if (envName === "DATABASE_URL") throw new Error("DATABASE_URL not found");
      continue;
    }
    console.log(`\n=== Seeding embeddings for ${label} ===`);
    const client = new Client({ connectionString: dbUrl });
    client.on("error", (err) => console.error(`Postgres client error (${label}):`, err));
    await client.connect();
    try {
      await seedTenant(client, "org_174b7050db1c4a22", STANDARD_COMPANY_POLICIES);
      await seedTenant(client, "org_8106ebb9e3674470", STRICT_COMPANY_POLICIES);
      await seedTenant(client, "org_demo_stockroom", STANDARD_COMPANY_POLICIES);
    } finally {
      await client.end().catch(() => {});
    }
  }
}

main().catch((err) => {
  console.error("Embed script failed:", err);
  process.exit(1);
});


