import { betterAuth } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { mcp } from "@better-auth/mcp";
import { cimd } from "@better-auth/cimd";
import { sso } from "@better-auth/sso";
import { Kysely } from "kysely";
import { D1Dialect } from "kysely-d1";
import { fetchClientMetadataResource } from "./cimd-fetch";

export interface AuthEnv {
  DB: D1Database;
  NOTES?: KVNamespace;
  BETTER_AUTH_SECRET: string;
  BETTER_AUTH_URL?: string;
}

export interface AuthContext {
  userId: string;
  email: string;
  name: string;
  orgId: string;
  role: string;
}

/**
 * Creates a Better Auth instance bound to the request's D1 database and base URL.
 * Supports:
 * - OAuth 2.1 + RFC 9728 Protected Resource Metadata via @better-auth/mcp
 * - Client ID Metadata Documents (CIMD, MCP 2026-07-28) via @better-auth/cimd
 * - Dynamic Client Registration (DCR) as spec fallback for older clients
 * - Companies (tenants) and roles via Better Auth's organization plugin
 */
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
          if (referenceId) {
            return { org_id: referenceId };
          }
          // Default to the user's primary company membership in D1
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
      user: {
        create: {
          after: async (user) => {
            // Create a personal company (tenant) on first sign-up/sign-in unless
            // the user's email domain already maps to a verified company SSO provider.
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

              await env.DB.batch([
                env.DB.prepare(
                  "INSERT INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)"
                ).bind(orgId, companyName, slug, now),
                env.DB.prepare(
                  "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)"
                ).bind(memberId, orgId, user.id, "admin", now),
              ]);
            }
          },
        },
      },
    },
  });
}

/**
 * Resolves and verifies the caller's current membership and role from D1 on every request.
 * Never trusts a stale role from the token alone, so demotion or removal takes effect immediately.
 */
export async function resolveTenantContext(
  env: AuthEnv,
  userId: string,
  orgIdFromToken: string | undefined
): Promise<AuthContext | { error: string; status: 403 }> {
  const userRow = await env.DB.prepare("SELECT id, email, name FROM user WHERE id = ?")
    .bind(userId)
    .first<{ id: string; email: string; name: string }>();

  if (!userRow) {
    return { error: "Authenticated user record not found.", status: 403 };
  }

  // Company comes only from the verified token (or user's sole personal org if token omitted org_id)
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

  // Re-check membership and current role in D1 on every request
  const memberRow = await env.DB.prepare(
    "SELECT role FROM member WHERE organizationId = ? AND userId = ?"
  )
    .bind(targetOrgId, userId)
    .first<{ role: string }>();

  if (!memberRow) {
    return {
      error: `User '${userId}' is no longer a member of company '${targetOrgId}'.`,
      status: 403,
    };
  }

  return {
    userId: userRow.id,
    email: userRow.email,
    name: userRow.name,
    orgId: targetOrgId,
    role: memberRow.role,
  };
}
