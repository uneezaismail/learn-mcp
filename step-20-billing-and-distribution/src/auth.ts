import { betterAuth } from "better-auth";
import { verifyPassword as verifyScryptPassword } from "better-auth/crypto";
import { jwt, organization } from "better-auth/plugins";
import { mcp } from "@better-auth/mcp";
import { cimd } from "@better-auth/cimd";
import { sso } from "@better-auth/sso";
import { Kysely } from "kysely";
import { D1Dialect } from "kysely-d1";
import { fetchClientMetadataResource } from "./cimd-fetch";
import { forTenant, seedCompanyEmbeddings } from "./db";
import type { EmbeddingEnv } from "./embeddings";
import { STANDARD_COMPANY_POLICIES, STRICT_COMPANY_POLICIES } from "./policies-data";
import type { TenantContext, TenantEnv, TenantTier } from "./tenant";

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

async function hashPasswordFast(password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"]
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations: 100000 },
    key,
    256
  );
  return `pbkdf2$${bytesToHex(salt)}$${bytesToHex(new Uint8Array(bits))}`;
}

async function verifyPasswordFast({
  hash,
  password,
}: {
  hash: string;
  password: string;
}): Promise<boolean> {
  if (!hash.startsWith("pbkdf2$")) {
    return verifyScryptPassword({ hash, password });
  }
  const parts = hash.split("$");
  if (parts.length !== 3) return false;
  const salt = hexToBytes(parts[1]);
  const expectedHex = parts[2];
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"]
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations: 100000 },
    key,
    256
  );
  const actualHex = bytesToHex(new Uint8Array(bits));
  if (actualHex.length !== expectedHex.length) return false;
  let diff = 0;
  for (let i = 0; i < actualHex.length; i++) {
    diff |= actualHex.charCodeAt(i) ^ expectedHex.charCodeAt(i);
  }
  return diff === 0;
}

export interface AuthEnv extends TenantEnv, EmbeddingEnv {
  DB: D1Database;
  BETTER_AUTH_SECRET: string;
  BETTER_AUTH_URL?: string;
}

export type AuthContext = TenantContext;

export function createAuth(env: AuthEnv, baseURL: string) {
  const db = new Kysely({
    dialect: new D1Dialect({ database: env.DB }),
  });

  const resourceUrl = `${baseURL}/mcp`;

  return betterAuth({
    baseURL,
    secret: env.BETTER_AUTH_SECRET,
    database: {
      db,
      type: "sqlite",
    },
    emailAndPassword: {
      enabled: true,
      password: {
        hash: hashPasswordFast,
        verify: verifyPasswordFast,
      },
    },
    trustedOrigins: [
      baseURL,
      "https://claude.ai",
      "https://chatgpt.com",
      "https://chat.openai.com",
    ],
    plugins: [
      jwt(),
      organization(),
      mcp({
        loginPage: "/login",
        consentPage: "/consent",
        resource: resourceUrl,
        allowDynamicClientRegistration: true,
        scopes: ["openid", "profile", "email", "offline_access", "sales:read", "sales:write"],
        customAccessTokenClaims: async ({ user, referenceId }) => {
          if (!user) return {};

          // 1. Explicit referenceId passed during OAuth consent takes priority (if user is still a member)
          if (referenceId) {
            const verified = await env.DB.prepare(
              "SELECT organizationId FROM member WHERE organizationId = ? AND userId = ? LIMIT 1"
            )
              .bind(referenceId, user.id)
              .first<{ organizationId: string }>();
            if (verified) return { org_id: verified.organizationId };
          }

          // 2. Otherwise honor the user's most recent activeOrganizationId selected on /consent
          const activeSession = await env.DB.prepare(
            `SELECT s.activeOrganizationId
             FROM session s
             JOIN member m ON m.organizationId = s.activeOrganizationId AND m.userId = s.userId
             WHERE s.userId = ? AND s.activeOrganizationId IS NOT NULL
             ORDER BY s.updatedAt DESC LIMIT 1`
          )
            .bind(user.id)
            .first<{ activeOrganizationId: string }>();

          if (activeSession?.activeOrganizationId) {
            return { org_id: activeSession.activeOrganizationId };
          }

          // 3. Fall back to the user's primary company membership
          const membership = await env.DB.prepare(
            "SELECT organizationId FROM member WHERE userId = ? ORDER BY createdAt ASC LIMIT 1"
          )
            .bind(user.id)
            .first<{ organizationId: string }>();
          return membership ? { org_id: membership.organizationId } : {};
        },
      }),
      cimd({
        fetchClientMetadataResource,
        metadataProfile: "mcp-2026-07-28",
      }),
      sso({
        domainVerification: {
          enabled: true,
        },
        organizationProvisioning: {
          disabled: false,
          defaultRole: "member",
        },
      }),
    ],
    databaseHooks: {
      session: {
        create: {
          before: async (session) => {
            const membership = await env.DB.prepare(
              "SELECT organizationId FROM member WHERE userId = ? ORDER BY createdAt ASC LIMIT 1"
            )
              .bind(session.userId)
              .first<{ organizationId: string }>();
            if (membership) {
              return { data: { ...session, activeOrganizationId: membership.organizationId } };
            }
          },
        },
      },
      user: {
        create: {
          after: async (user) => {
            const existing = await env.DB.prepare(
              "SELECT id FROM member WHERE userId = ? LIMIT 1"
            )
              .bind(user.id)
              .first<{ id: string }>();

            const emailDomain = user.email.split("@")[1]?.toLowerCase();
            const ssoOrg = emailDomain
              ? await env.DB.prepare(
                  "SELECT organizationId FROM ssoProvider WHERE lower(domain) = ? AND domainVerified = 1 AND organizationId IS NOT NULL LIMIT 1"
                )
                  .bind(emailDomain)
                  .first<{ organizationId: string }>()
              : null;

            if (!existing && !ssoOrg) {
              const orgId = `org_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
              const memberId = `mem_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
              const now = new Date().toISOString();
              const companyName = user.name ? `${user.name}'s Company` : "Personal Company";
              const slug = `personal-${user.id.slice(0, 8).toLowerCase()}-${Date.now().toString(36)}`;

              const orgCountRow = await env.DB.prepare("SELECT COUNT(*) AS cnt FROM organization")
                .first<{ cnt: number }>();
              const isFirstCompany = !orgCountRow || Number(orgCountRow.cnt) === 0;
              const policiesToSeed = isFirstCompany
                ? STANDARD_COMPANY_POLICIES
                : STRICT_COMPANY_POLICIES;

              await env.DB.batch([
                env.DB.prepare(
                  "INSERT INTO organization (id, name, slug, metadata, createdAt) VALUES (?, ?, ?, ?, ?)"
                ).bind(orgId, companyName, slug, JSON.stringify({ tier: "shared" }), now),
                env.DB.prepare(
                  "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)"
                ).bind(memberId, orgId, user.id, "admin", now),
              ]);

              // Seed initial settings, categories, and pgvector embeddings for the new company on shared Hyperdrive
              if (env.HYPERDRIVE || env.DATABASE_URL) {
                try {
                  await forTenant(env, { orgId, tier: "shared" }, async (runSql) => {
                    await runSql(
                      `INSERT INTO public.tenants (org_id, tier, db_binding)
                       VALUES ($1, 'shared', 'HYPERDRIVE') ON CONFLICT (org_id) DO NOTHING`,
                      [orgId]
                    );
                    await runSql(
                      `INSERT INTO public.company_settings (org_id, currency, fiscal_year_start_month, sales_threshold)
                       VALUES ($1, 'PKR', 7, 1000.00) ON CONFLICT (org_id) DO NOTHING`,
                      [orgId]
                    );
                    await runSql(
                      `INSERT INTO public.company_subscriptions (org_id, plan_id, status)
                       VALUES ($1, 'free', 'active') ON CONFLICT (org_id) DO NOTHING`,
                      [orgId]
                    );
                    await runSql(
                      `INSERT INTO public.company_playbooks (org_id, sales_target, product_terms, signoff_steps)
                       VALUES ($1, $2, $3, $4) ON CONFLICT (org_id) DO NOTHING`,
                      isFirstCompany
                        ? [
                            orgId,
                            "Achieve 15% month-over-month wholesale growth across core staples.",
                            "First-time accounts up to 15% introductory discount; bulk 50+ units qualify for 8% rebate.",
                            "Sales manager approval required before applying introductory or cold-chain promotional discounts.",
                          ]
                        : [
                            orgId,
                            "Maintain conservative 8% quarterly growth with strict cash-flow discipline.",
                            "Introductory discount strictly capped at 10%; first three orders require COD before Net-15.",
                            "Dual finance and director sign-off required for any discount above 5% or credit extension.",
                          ]
                    );
                    await runSql(
                      `INSERT INTO public.categories (org_id, category_id, name) VALUES
                       ($1, 'cat_grains', 'Grains & Staples'),
                       ($1, 'cat_oils', 'Oils & Ghee'),
                       ($1, 'cat_pulses', 'Pulses & Lentils'),
                       ($1, 'cat_spices', 'Spices'),
                       ($1, 'cat_beverages', 'Beverages'),
                       ($1, 'cat_frozen', 'Frozen Foods')
                       ON CONFLICT DO NOTHING`,
                      [orgId]
                    );
                    await runSql(
                      `INSERT INTO public.customers (org_id, customer_id, name, email, city) VALUES
                       ($1, 'cust_kf', 'Karachi Foods', 'orders@karachifoods.pk', 'Karachi'),
                       ($1, 'cust_lm', 'Lahore Mart', 'purchasing@lahoremart.pk', 'Lahore'),
                       ($1, 'cust_it', 'Islamabad Traders', 'supply@isbtraders.pk', 'Islamabad')
                       ON CONFLICT DO NOTHING`,
                      [orgId]
                    );
                    await seedCompanyEmbeddings(runSql, orgId, policiesToSeed, env);
                    await runSql(
                      `INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status) VALUES
                       ($1, 'ORD-1004', 'cust_kf', '2026-04-11', 'completed'),
                       ($1, 'ORD-1006', 'cust_lm', '2026-06-15', 'completed'),
                       ($1, 'ORD-1007', 'cust_kf', '2026-07-09', 'completed'),
                       ($1, 'ORD-1008', 'cust_it', '2026-08-21', 'completed'),
                       ($1, 'ORD-1009', 'cust_lm', '2026-09-12', 'completed'),
                       ($1, 'ORD-1011', 'cust_kf', '2026-11-05', 'completed'),
                       ($1, 'ORD-1012', 'cust_lm', '2026-11-18', 'pending')
                       ON CONFLICT DO NOTHING`,
                      [orgId]
                    );
                    await runSql(
                      `INSERT INTO public.order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES
                       ($1, 'ORD-1004', 1, 'prod_rice', 12, 21.00),
                       ($1, 'ORD-1006', 1, 'prod_oil', 10, 25.00),
                       ($1, 'ORD-1007', 1, 'prod_rice', 25, 21.00),
                       ($1, 'ORD-1008', 1, 'prod_tea', 40, 7.25),
                       ($1, 'ORD-1009', 1, 'prod_oil', 14, 25.00),
                       ($1, 'ORD-1011', 1, 'prod_rice', 30, 21.00),
                       ($1, 'ORD-1012', 1, 'prod_coldbox', 2, 120.00)
                       ON CONFLICT DO NOTHING`,
                      [orgId]
                    );
                  });
                } catch {
                  // Non-fatal if Neon or Workers AI is temporarily unavailable during sign-up
                }
              }
            }
          },
        },
      },
    },
  });
}

/**
 * Resolves and verifies `{ orgId, userId, role, tier }` from the verified token and live D1 membership.
 * Never trusts stale roles in the token or any company/user ID passed as tool input.
 */
export async function resolveTenantContext(
  env: AuthEnv,
  userId: string,
  orgIdFromToken: string | undefined
): Promise<TenantContext | { error: string; status: 403 }> {
  const userRow = await env.DB.prepare("SELECT id, email, name FROM user WHERE id = ?")
    .bind(userId)
    .first<{ id: string; email: string; name: string }>();

  if (!userRow) {
    return { error: "Authenticated user record not found.", status: 403 };
  }

  let targetOrgId = orgIdFromToken;
  if (!targetOrgId) {
    const firstMembership = await env.DB.prepare(
      "SELECT organizationId FROM member WHERE userId = ? ORDER BY createdAt ASC LIMIT 1"
    )
      .bind(userId)
      .first<{ organizationId: string }>();
    targetOrgId = firstMembership?.organizationId;
  }

  if (!targetOrgId) {
    return { error: "User does not belong to any company (tenant).", status: 403 };
  }

  const memberRow = await env.DB.prepare(
    `SELECT m.role, o.metadata
     FROM member m
     JOIN organization o ON o.id = m.organizationId
     WHERE m.organizationId = ? AND m.userId = ?`
  )
    .bind(targetOrgId, userId)
    .first<{ role: string; metadata: string | null }>();

  if (!memberRow) {
    return {
      error: `User '${userId}' is no longer a member of company '${targetOrgId}'.`,
      status: 403,
    };
  }

  let tier: TenantTier = "shared";
  if (memberRow.metadata) {
    try {
      const parsed = JSON.parse(memberRow.metadata) as { tier?: string };
      if (parsed.tier === "enterprise") {
        tier = "enterprise";
      }
    } catch {
      tier = "shared";
    }
  }

  return {
    orgId: targetOrgId,
    userId: userRow.id,
    email: userRow.email,
    name: userRow.name,
    role: memberRow.role,
    tier,
  };
}
