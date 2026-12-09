import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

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

async function stripeFormRequest(secretKey, endpoint, params) {
  const res = await fetch(`https://api.stripe.com/v1${endpoint}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${secretKey}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams(params).toString(),
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(`Stripe POST ${endpoint} (${res.status}): ${JSON.stringify(data)}`);
  }
  return data;
}

async function stripeGet(secretKey, endpoint) {
  const res = await fetch(`https://api.stripe.com/v1${endpoint}`, {
    headers: { Authorization: `Bearer ${secretKey}` },
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(`Stripe GET ${endpoint} (${res.status}): ${JSON.stringify(data)}`);
  }
  return data;
}

async function ensureMonthlyPrice(secretKey, spec) {
  const existing = await stripeGet(
    secretKey,
    `/prices?lookup_keys[]=${encodeURIComponent(spec.lookupKey)}&active=true&limit=1`
  );
  if (Array.isArray(existing.data) && existing.data.length > 0) {
    return existing.data[0].id;
  }

  const product = await stripeFormRequest(secretKey, "/products", {
    name: spec.productName,
    description: spec.description,
    "metadata[plan_id]": spec.planId,
  });

  const price = await stripeFormRequest(secretKey, "/prices", {
    product: product.id,
    unit_amount: String(spec.priceCents),
    currency: "usd",
    "recurring[interval]": "month",
    lookup_key: spec.lookupKey,
  });
  return price.id;
}

async function main() {
  const stripeKey = (loadEnvVar("STRIPE_SECRET_KEY") || "").trim();
  if (!stripeKey) {
    throw new Error("Missing STRIPE_SECRET_KEY in env or .dev.vars.");
  }
  if (!stripeKey.startsWith("sk_test_")) {
    throw new Error("Safety stop: scripts/setup-stripe.mjs only runs with Stripe test keys (sk_test_...).");
  }

  const proPriceId = await ensureMonthlyPrice(stripeKey, {
    planId: "pro",
    productName: "Stockroom Sales — Growth Pro",
    description: "2,000 tool calls, 50 sales reports, and 30 bulk imports per UTC month",
    priceCents: 2900,
    lookupKey: "stockroom_pro_monthly",
  });

  const teamPriceId = await ensureMonthlyPrice(stripeKey, {
    planId: "team",
    productName: "Stockroom Sales — Scale Team",
    description: "10,000 tool calls, 250 sales reports, and 200 bulk imports per UTC month",
    priceCents: 9900,
    lookupKey: "stockroom_team_monthly",
  });

  console.log(`STRIPE_PRICE_PRO=${proPriceId}`);
  console.log(`STRIPE_PRICE_TEAM=${teamPriceId}`);
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
