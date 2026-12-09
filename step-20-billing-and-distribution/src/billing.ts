import { DEFAULT_BILLING_PLANS, type PlanId } from "./db";
import type { BillingUsageMetric } from "./user-state";

export const STRIPE_SIGNATURE_TOLERANCE_SECONDS = 300;
export const ADMIN_BILLING_ROLES = new Set(["owner", "admin"]);

export interface StripeCheckoutResult {
  sessionId: string;
  checkoutUrl: string;
  targetPlanId: PlanId;
  mode: "stripe_test" | "configured_fallback";
}

function constantTimeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length || a.length === 0) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function bytesToHex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Verifies Stripe's `Stripe-Signature` header (`t=<unix>,v1=<hmac_sha256>`) using Web Crypto HMAC-SHA256
 * with timestamp tolerance and constant-time comparison.
 */
export async function verifyStripeWebhookSignature(opts: {
  payload: string;
  sigHeader: string | null;
  webhookSecret: string;
  nowSeconds?: number;
  toleranceSeconds?: number;
}): Promise<{ ok: true; timestamp: number } | { ok: false; error: string }> {
  const {
    payload,
    sigHeader,
    webhookSecret,
    nowSeconds = Math.floor(Date.now() / 1000),
    toleranceSeconds = STRIPE_SIGNATURE_TOLERANCE_SECONDS,
  } = opts;

  if (!webhookSecret) {
    return { ok: false, error: "Stripe webhook secret is not configured." };
  }
  if (!sigHeader) {
    return { ok: false, error: "Missing Stripe-Signature header." };
  }

  let timestamp = 0;
  const v1Sigs: string[] = [];
  for (const part of sigHeader.split(",")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key === "t") {
      timestamp = Number.parseInt(val, 10);
    } else if (key === "v1" && val.length > 0) {
      v1Sigs.push(val.toLowerCase());
    }
  }

  if (!Number.isFinite(timestamp) || timestamp <= 0 || v1Sigs.length === 0) {
    return { ok: false, error: "Malformed Stripe-Signature header." };
  }
  if (Math.abs(nowSeconds - timestamp) > toleranceSeconds) {
    return { ok: false, error: "Stripe-Signature timestamp outside tolerance window." };
  }

  const encoder = new TextEncoder();
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    encoder.encode(webhookSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signed = await crypto.subtle.sign("HMAC", cryptoKey, encoder.encode(`${timestamp}.${payload}`));
  const expectedHex = bytesToHex(signed);

  const matched = v1Sigs.some((sig) => constantTimeEqualHex(sig, expectedHex));
  if (!matched) {
    return { ok: false, error: "Invalid Stripe webhook signature." };
  }

  return { ok: true, timestamp };
}

/**
 * Helper used in tests to generate valid Stripe-Signature headers.
 */
export async function signStripeWebhookPayload(
  payload: string,
  webhookSecret: string,
  timestamp = Math.floor(Date.now() / 1000)
): Promise<string> {
  const encoder = new TextEncoder();
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    encoder.encode(webhookSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signed = await crypto.subtle.sign("HMAC", cryptoKey, encoder.encode(`${timestamp}.${payload}`));
  return `t=${timestamp},v1=${bytesToHex(signed)}`;
}

/**
 * Creates a server-side Stripe Checkout Session in test mode via Stripe's REST API.
 * Never exposes Stripe secret keys to widgets or callers, and always validates `sk_test_`.
 */
export async function createStripeCheckoutSession(opts: {
  stripeSecretKey: string;
  targetPlanId: Exclude<PlanId, "free">;
  baseUrl: string;
  customerEmail?: string;
  priceIdOverride?: string;
  fetchImpl?: typeof fetch;
}): Promise<StripeCheckoutResult> {
  const plan = DEFAULT_BILLING_PLANS[opts.targetPlanId];
  const fetchFn = opts.fetchImpl ?? fetch;

  if (!opts.stripeSecretKey) {
    throw new Error(
      "STRIPE_SECRET_KEY is not configured. Add your Stripe test-mode secret key (`wrangler secret put STRIPE_SECRET_KEY` / `.dev.vars`)."
    );
  }
  if (opts.stripeSecretKey.startsWith("sk_live_") || opts.stripeSecretKey.startsWith("rk_live_")) {
    throw new Error("Live Stripe keys are not permitted. Use Stripe test mode only.");
  }

  const form = new URLSearchParams();
  form.set("mode", "subscription");
  form.set("success_url", `${opts.baseUrl}/billing/success?session_id={CHECKOUT_SESSION_ID}`);
  form.set("cancel_url", `${opts.baseUrl}/billing/cancel`);
  if (opts.customerEmail) {
    form.set("customer_email", opts.customerEmail);
  }
  if (opts.priceIdOverride) {
    form.set("line_items[0][price]", opts.priceIdOverride);
    form.set("line_items[0][quantity]", "1");
  } else {
    form.set("line_items[0][price_data][currency]", plan.currency);
    form.set("line_items[0][price_data][unit_amount]", String(plan.priceCents));
    form.set("line_items[0][price_data][recurring][interval]", "month");
    form.set("line_items[0][price_data][product_data][name]", `Stockroom Sales — ${plan.displayName}`);
    form.set("line_items[0][quantity]", "1");
  }

  const response = await fetchFn("https://api.stripe.com/v1/checkout/sessions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${opts.stripeSecretKey}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: form.toString(),
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => "");
    throw new Error(`Stripe Checkout creation failed (${response.status}): ${errText.slice(0, 200)}`);
  }

  const json = (await response.json()) as { id?: string; url?: string };
  if (!json.id || !json.url) {
    throw new Error("Stripe Checkout API returned an incomplete session payload.");
  }

  return {
    sessionId: json.id,
    checkoutUrl: json.url,
    targetPlanId: opts.targetPlanId,
    mode: "stripe_test",
  };
}

export function formatLimitExceededMessage(opts: {
  planName: string;
  metric: BillingUsageMetric;
  used: number;
  limit: number;
  resetsAt: string;
  upgradeUrl?: string | null;
  directoryListingMode?: string;
}): string {
  const metricLabels: Record<BillingUsageMetric, string> = {
    tool_calls: "monthly tool calls",
    reports: "monthly report runs",
    imports: "monthly bulk imports",
  };
  const label = metricLabels[opts.metric];
  const resetDate = opts.resetsAt.slice(0, 10);
  const base =
    `Plan limit reached (${opts.planName}): used ${opts.used} of ${opts.limit} ${label}. ` +
    `Usage resets on ${resetDate} UTC.`;

  // ChatGPT directory plugin compliance (OpenAI Guidelines §5.1): omit upgrade promotion/checkout links.
  if ((opts.directoryListingMode ?? "").toLowerCase() === "chatgpt") {
    return `${base} Contact your workspace administrator for quota options.`;
  }

  if (opts.upgradeUrl) {
    return `${base} Upgrade outside the chat via Stripe Checkout: ${opts.upgradeUrl} (or call get_my_plan / upgrade_plan).`;
  }
  return `${base} Call \`get_my_plan\` or \`upgrade_plan\` to upgrade outside the chat via Stripe Checkout.`;
}
