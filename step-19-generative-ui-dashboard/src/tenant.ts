export type TenantTier = "shared" | "enterprise";

export interface TenantContext {
  orgId: string;
  userId: string;
  email: string;
  name: string;
  role: string;
  tier: TenantTier;
}

/**
 * Standard tenant envelope for asynchronous background work (Queues, Workflows, Tasks, Events).
 * Background handlers must re-verify membership and role in D1 before consequential actions.
 */
export interface TenantEnvelope {
  orgId: string;
  userId: string;
  requestId: string;
}

export interface TenantEnv {
  DB: D1Database;
  TENANT_KV?: KVNamespace;
  HYPERDRIVE?: Hyperdrive;
  HYPERDRIVE_ENTERPRISE?: Hyperdrive;
  DATABASE_URL?: string;
  ENTERPRISE_DATABASE_URL?: string;
}

/**
 * Builds a tenant-scoped Workers KV key: `org:<orgId>:<part1>:<part2>...`
 * Sanitizes segments so one tenant can never collide with or inject another tenant's key.
 */
export function tenantKey(
  ctx: Pick<TenantContext, "orgId">,
  ...parts: string[]
): string {
  if (!ctx.orgId) {
    throw new Error("tenantKey requires a non-empty orgId.");
  }
  const cleanOrg = ctx.orgId.replace(/[^a-zA-Z0-9._-]/g, "_");
  const cleanParts = parts
    .filter((p) => p.length > 0)
    .map((p) => p.replace(/[^a-zA-Z0-9._-]/g, "_"));
  if (cleanParts.length === 0) {
    throw new Error("tenantKey requires at least one non-empty key segment.");
  }
  return `org:${cleanOrg}:${cleanParts.join(":")}`;
}

/**
 * Builds a deterministic Durable Object name scoped to company (and optionally user).
 */
export function tenantObjectName(
  ctx: Pick<TenantContext, "orgId" | "userId">,
  scope: "user" | "org" = "user"
): string {
  if (!ctx.orgId) {
    throw new Error("tenantObjectName requires a non-empty orgId.");
  }
  if (scope === "org") {
    return `org:${ctx.orgId}`;
  }
  if (!ctx.userId) {
    throw new Error("tenantObjectName requires a non-empty userId for user scope.");
  }
  return `org:${ctx.orgId}:user:${ctx.userId}`;
}

/**
 * Creates a TenantEnvelope for background jobs, queues, workflows, tasks, and events.
 */
export function createTenantEnvelope(
  ctx: Pick<TenantContext, "orgId" | "userId">,
  requestId = crypto.randomUUID()
): TenantEnvelope {
  return {
    orgId: ctx.orgId,
    userId: ctx.userId,
    requestId,
  };
}

/**
 * Routes a TenantContext to the appropriate database binding (shared vs. dedicated enterprise).
 * Tools never inspect or branch on tier directly.
 */
export function getTenantDbConfig(
  env: Pick<TenantEnv, "HYPERDRIVE" | "HYPERDRIVE_ENTERPRISE" | "DATABASE_URL" | "ENTERPRISE_DATABASE_URL">,
  tier: TenantTier
): { hyperdrive?: Hyperdrive; databaseUrl?: string } {
  if (tier === "enterprise") {
    return {
      hyperdrive: env.HYPERDRIVE_ENTERPRISE ?? env.HYPERDRIVE,
      databaseUrl: env.ENTERPRISE_DATABASE_URL ?? env.DATABASE_URL,
    };
  }
  return {
    hyperdrive: env.HYPERDRIVE,
    databaseUrl: env.DATABASE_URL,
  };
}
