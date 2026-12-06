import {
  acceptedContent,
  checkResourceAllowed,
  createRequestStateCodec,
  inputRequired,
  type AuthInfo,
  type RequestStateCodec,
  type ServerContext,
} from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { assertQueryIncludesOrgFilter, forTenant, type DbEnv, type SqlRunner } from "./db";
import type { TenantContext } from "./tenant";

export interface SecretAccessEnv {
  BETTER_AUTH_SECRET?: string;
  REQUEST_STATE_SECRET?: string;
  DATABASE_URL?: string;
  ENTERPRISE_DATABASE_URL?: string;
}

/**
 * Centralized secret accessor for request-state HMAC sealing/verification (`REQUEST_STATE_SECRET` -> `BETTER_AUTH_SECRET`).
 */
export function getSigningSecret(env: SecretAccessEnv): string {
  return env.REQUEST_STATE_SECRET || env.BETTER_AUTH_SECRET || "";
}

/**
 * Centralized secret accessor for Better Auth / task HMAC verification.
 */
export function getAuthSecret(env: SecretAccessEnv): string {
  return env.BETTER_AUTH_SECRET ?? "";
}

/**
 * Collects configured server secrets/connection strings for automated error/log redaction.
 */
export function getSecretsToScrub(env: SecretAccessEnv): string[] {
  return [
    env.BETTER_AUTH_SECRET,
    env.REQUEST_STATE_SECRET,
    env.DATABASE_URL,
    env.ENTERPRISE_DATABASE_URL,
  ].filter((s): s is string => typeof s === "string" && s.length >= 8);
}

export const REQUEST_STATE_TTL_SECONDS = 300;
export const WRITE_TOOLS_SCOPE = "sales:write";
export const READ_TOOLS_SCOPE = "sales:read";

export interface SealedConfirmPayload {
  orgId: string;
  userId: string;
  toolName: string;
  argsHash: string;
  action: string;
  target: string;
  nonce: string;
}

export type TokenValidationResult =
  | {
      ok: true;
      authInfo: AuthInfo;
    }
  | {
      ok: false;
      status: 401;
      error: string;
    };

/**
 * Strips ASCII control characters from untrusted database, CSV, or event text before
 * returning it in tool responses so injected formatting or terminal sequences cannot mislead hosts.
 */
export function sanitizeUntrustedText(raw: string, maxLength = 500): string {
  return raw
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
}

/**
 * Scrubs database URLs, Bearer tokens, Neon passwords, and known server secrets from logs,
 * error messages, and audit log summaries.
 */
export function redactSecrets(text: string, secretValues: string[] = []): string {
  let out = text
    .replace(/postgres(?:ql)?:\/\/[^\s"'`]+/gi, "postgresql://[REDACTED]")
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
    .replace(/npg_[A-Za-z0-9_-]+/g, "[REDACTED_NEON_KEY]")
    .replace(/sha256=[0-9a-f]{32,}/gi, "sha256=[REDACTED]");

  for (const secret of secretValues) {
    if (secret && secret.length >= 8) {
      out = out.split(secret).join("[REDACTED_SECRET]");
    }
  }
  return out;
}

/**
 * Validates OAuth token claims against this server's issuer, audience (`${baseURL}/mcp`),
 * subject (`sub`), and expiration (`exp`), rejecting cross-service or expired tokens.
 * User tokens are never forwarded downstream to any other service.
 */
export function validateMcpTokenClaims(
  claims: Record<string, unknown>,
  rawToken: string,
  baseURL: string
): TokenValidationResult {
  const sub = typeof claims.sub === "string" ? claims.sub : "";
  if (!sub) {
    return { ok: false, status: 401, error: "Token missing 'sub' claim." };
  }

  const nowSec = Math.floor(Date.now() / 1000);
  if (claims.exp !== undefined) {
    const expNum = Number(claims.exp);
    if (!Number.isFinite(expNum) || expNum <= nowSec) {
      return { ok: false, status: 401, error: "Access token has expired." };
    }
  }

  const normalizedBase = baseURL.replace(/\/+$/, "");
  const expectedResource = `${normalizedBase}/mcp`;

  // Issuer check: accept Better Auth's `/api/auth` issuer or exact origin baseURL.
  if (claims.iss !== undefined) {
    const iss = String(claims.iss).replace(/\/+$/, "");
    if (iss !== `${normalizedBase}/api/auth` && iss !== normalizedBase) {
      return {
        ok: false,
        status: 401,
        error: `Unauthorized: untrusted token issuer '${iss}'.`,
      };
    }
  }

  // Audience check: token MUST be scoped to this MCP server resource (never another service).
  const rawAud = claims.aud;
  const rawResource = claims.resource;
  const candidates: string[] = [];
  if (typeof rawAud === "string" && rawAud.length > 0) {
    candidates.push(rawAud);
  } else if (Array.isArray(rawAud)) {
    for (const entry of rawAud) {
      if (typeof entry === "string" && entry.length > 0) candidates.push(entry);
    }
  }
  if (typeof rawResource === "string" && rawResource.length > 0) {
    candidates.push(rawResource);
  }

  if (candidates.length === 0) {
    return {
      ok: false,
      status: 401,
      error: "Unauthorized: token missing 'aud' claim for this MCP server.",
    };
  }

  const expectedUrl = new URL(expectedResource);
  const audienceOk = candidates.some((cand) => {
    try {
      const candUrl = new URL(cand);
      return checkResourceAllowed({ requestedResource: candUrl, configuredResource: expectedUrl });
    } catch {
      return cand.replace(/\/+$/, "") === expectedResource;
    }
  });

  if (!audienceOk) {
    return {
      ok: false,
      status: 401,
      error: `Unauthorized: token audience does not match '${expectedResource}'.`,
    };
  }

  const scopeStr = typeof claims.scope === "string" ? claims.scope : "";
  const scopes = scopeStr
    .split(/\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  const clientId =
    (typeof claims.azp === "string" && claims.azp) ||
    (typeof claims.client_id === "string" && claims.client_id) ||
    sub;

  return {
    ok: true,
    authInfo: {
      token: rawToken,
      clientId,
      scopes,
      ...(typeof claims.exp === "number" ? { expiresAt: claims.exp } : {}),
      resource: expectedUrl,
    },
  };
}

/**
 * Checks whether an `AuthInfo` carries all required OAuth scopes.
 */
export function hasRequiredScopes(authInfo: AuthInfo | undefined, required: string[]): boolean {
  if (!authInfo) return false;
  const held = new Set(authInfo.scopes);
  return required.every((s) => held.has(s));
}

async function sha256Bytes(input: string): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return new Uint8Array(digest);
}

export async function hashToolArguments(toolName: string, args: Record<string, unknown>): Promise<string> {
  const sortedKeys = Object.keys(args).sort();
  const canonical: Record<string, unknown> = {};
  for (const k of sortedKeys) {
    canonical[k] = args[k];
  }
  const bytes = await sha256Bytes(`${toolName}:${JSON.stringify(canonical)}`);
  return Array.from(bytes.slice(0, 16), (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Builds the SDK v2 `RequestStateCodec` configured with:
 * - domain-separated 256-bit HMAC key derived from `REQUEST_STATE_SECRET` (or `BETTER_AUTH_SECRET`)
 * - 300-second expiry
 * - `bind` callback tying sealed state to `(orgId, userId)` so cross-user or cross-company
 *   state replays are refused by `ServerOptions.requestState.verify` before handlers execute.
 */
export async function createBoundRequestStateCodec(
  secret: string,
  getTenantBind: () => { orgId: string; userId: string } | undefined
): Promise<RequestStateCodec<SealedConfirmPayload>> {
  const keyBytes = await sha256Bytes(`stockroom:step17:requestState:${secret}`);
  return createRequestStateCodec<SealedConfirmPayload>({
    key: keyBytes,
    ttlSeconds: REQUEST_STATE_TTL_SECONDS,
    bind: () => {
      const tenant = getTenantBind();
      return tenant ? `${tenant.orgId}\0${tenant.userId}` : "unbound";
    },
  });
}

export const DestructiveConfirmFormSchema = z.object({
  confirmTarget: z
    .string()
    .min(1)
    .max(200)
    .describe("Type the exact target identifier requested to confirm this irreversible action"),
  confirm: z.boolean().describe("Set to true to confirm execution"),
});

export interface DestructiveConfirmationCheck {
  confirmed: boolean;
  elicitationResult?: ReturnType<typeof inputRequired>;
  fallbackResult?: {
    content: Array<{ type: "text"; text: string }>;
    structuredContent: Record<string, unknown>;
  };
  errorMessage?: string;
}

/**
 * Enforces explicit human confirmation for every destructive/irreversible tool via:
 * 1) MCP 2026-07-28 `input_required` form-mode elicitation + SDK `createRequestStateCodec`, OR
 * 2) Two-call fallback returning a sealed `confirmationToken` + required `confirmTarget` text
 *    for clients without elicitation capability.
 *
 * Binds `orgId`, `userId`, `toolName`, and `argsHash` inside the HMAC-protected payload so
 * confirmations cannot be altered across arguments, users, or companies.
 */
export async function enforceDestructiveConfirmation(opts: {
  secret: string;
  tenantCtx: Pick<TenantContext, "orgId" | "userId">;
  toolName: string;
  actionSummary: string;
  expectedTarget: string;
  argsToBind: Record<string, unknown>;
  confirmationToken?: string;
  confirmTarget?: string;
  mcpReq?: ServerContext["mcpReq"];
  clientCapabilities?: unknown;
}): Promise<DestructiveConfirmationCheck> {
  const codec = await createBoundRequestStateCodec(opts.secret, () => ({
    orgId: opts.tenantCtx.orgId,
    userId: opts.tenantCtx.userId,
  }));
  const argsHash = await hashToolArguments(opts.toolName, opts.argsToBind);
  const dummyCtx = {} as ServerContext;

  const elicitResponse = acceptedContent(
    opts.mcpReq?.inputResponses,
    "confirm",
    DestructiveConfirmFormSchema
  );
  const mrtrState = opts.mcpReq?.requestState<SealedConfirmPayload>();

  // 1. Check MRTR / Elicitation round-trip response
  if (elicitResponse || mrtrState) {
    if (!mrtrState) {
      return { confirmed: false, errorMessage: "Forbidden: missing sealed requestState on confirmation retry." };
    }
    if (
      mrtrState.orgId !== opts.tenantCtx.orgId ||
      mrtrState.userId !== opts.tenantCtx.userId ||
      mrtrState.toolName !== opts.toolName ||
      mrtrState.argsHash !== argsHash
    ) {
      return {
        confirmed: false,
        errorMessage: "Forbidden: requestState does not match this company, user, tool, or arguments.",
      };
    }
    if (!elicitResponse || !elicitResponse.confirm) {
      return { confirmed: false, errorMessage: `Cancelled: '${opts.toolName}' was not confirmed.` };
    }
    if (elicitResponse.confirmTarget.trim() !== opts.expectedTarget) {
      return {
        confirmed: false,
        errorMessage: `Confirmation text mismatch: expected exact '${opts.expectedTarget}'.`,
      };
    }
    return { confirmed: true };
  }

  // 2. Check two-call fallback (`confirmationToken` + typed `confirmTarget`)
  if (opts.confirmationToken !== undefined) {
    let decoded: SealedConfirmPayload;
    try {
      decoded = await codec.verify(opts.confirmationToken, dummyCtx);
    } catch (err) {
      const code = err instanceof Error ? err.message : "invalid";
      return {
        confirmed: false,
        errorMessage: `Invalid or expired confirmationToken (${code}). Request a new confirmation.`,
      };
    }
    if (
      decoded.orgId !== opts.tenantCtx.orgId ||
      decoded.userId !== opts.tenantCtx.userId ||
      decoded.toolName !== opts.toolName ||
      decoded.argsHash !== argsHash
    ) {
      return {
        confirmed: false,
        errorMessage: "Forbidden: confirmationToken was issued for a different company, user, tool, or arguments.",
      };
    }
    if ((opts.confirmTarget ?? "").trim() !== opts.expectedTarget) {
      return {
        confirmed: false,
        errorMessage: `Confirmation required: re-call ${opts.toolName} with exact confirmTarget '${opts.expectedTarget}'.`,
      };
    }
    return { confirmed: true };
  }

  // 3. First call: mint sealed HMAC state bound to (orgId, userId, toolName, argsHash)
  const payload: SealedConfirmPayload = {
    orgId: opts.tenantCtx.orgId,
    userId: opts.tenantCtx.userId,
    toolName: opts.toolName,
    argsHash,
    action: opts.actionSummary,
    target: opts.expectedTarget,
    nonce: crypto.randomUUID().replace(/-/g, "").slice(0, 12),
  };
  const sealedToken = await codec.mint(payload, dummyCtx);

  const caps = opts.clientCapabilities as { elicitation?: unknown } | undefined;
  const supportsElicitation = Boolean(caps?.elicitation);

  if (supportsElicitation) {
    const promptMessage =
      `${opts.actionSummary} This action cannot be undone. ` +
      `Type exact value '${opts.expectedTarget}' in confirmTarget and set confirm=true to proceed.`;

    return {
      confirmed: false,
      elicitationResult: inputRequired({
        inputRequests: {
          confirm: inputRequired.elicit({
            message: promptMessage,
            requestedSchema: DestructiveConfirmFormSchema,
          }),
        },
        requestState: sealedToken,
      }),
    };
  }

  return {
    confirmed: false,
    fallbackResult: {
      content: [
        {
          type: "text",
          text:
            `CONFIRMATION REQUIRED: ${opts.actionSummary} ` +
            `This action is irreversible. To confirm, re-call '${opts.toolName}' with confirmTarget='${opts.expectedTarget}' and confirmationToken='${sealedToken}'.`,
        },
      ],
      structuredContent: {
        status: "confirmation_required",
        action: opts.toolName,
        summary: opts.actionSummary,
        expectedTarget: opts.expectedTarget,
        confirmationToken: sealedToken,
        expiresInSeconds: REQUEST_STATE_TTL_SECONDS,
      },
    },
  };
}

export interface AuditLogEntry {
  auditId: string;
  orgId: string;
  userId: string;
  actorRole: string;
  toolName: string;
  outcome: "allowed" | "denied" | "error" | "input_required";
  durationMs: number;
  summary: string;
  createdAt: string;
}

/**
 * Records a secret-free, PII-free tool invocation entry into `public.audit_logs` under Forced RLS.
 */
export async function recordAuditLog(
  env: DbEnv & { USE_TEST_EMBEDDER?: string },
  tenantCtx: Pick<TenantContext, "orgId" | "userId" | "role" | "tier">,
  entry: {
    toolName: string;
    outcome: AuditLogEntry["outcome"];
    durationMs: number;
    summary: string;
    secretsToScrub?: string[];
  },
  sqlRunnerOverride?: SqlRunner
): Promise<void> {
  // In local Vitest (`USE_TEST_EMBEDDER=1`) tests without a mocked SQL runner,
  // avoid stalling on placeholder `127.0.0.1:5432` Hyperdrive TCP connects.
  if (!sqlRunnerOverride && env.USE_TEST_EMBEDDER === "1") {
    return;
  }

  const auditId = `aud_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const cleanSummary = sanitizeUntrustedText(
    redactSecrets(entry.summary, entry.secretsToScrub),
    240
  );
  const safeDuration = Math.max(0, Math.trunc(entry.durationMs));

  try {
    await forTenant(
      env,
      tenantCtx,
      async (runSql) => {
        const sql = `INSERT INTO public.audit_logs (
             org_id, audit_id, user_id, actor_role, tool_name, outcome, duration_ms, summary
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`;
        assertQueryIncludesOrgFilter(sql, "recordAuditLog.insert");
        await runSql(sql, [
          tenantCtx.orgId,
          auditId,
          tenantCtx.userId,
          tenantCtx.role,
          entry.toolName,
          entry.outcome,
          safeDuration,
          cleanSummary,
        ]);
      },
      sqlRunnerOverride
    );
  } catch {
    // Audit logging must not mask primary tool diagnostics if mock DB lacks audit_logs.
  }
}

export async function queryAuditLogs(
  runSql: SqlRunner,
  orgId: string,
  limit = 20
): Promise<AuditLogEntry[]> {
  const safeLimit = Math.max(1, Math.min(50, Math.trunc(limit)));
  const sql = `SELECT audit_id, org_id, user_id, actor_role, tool_name, outcome, duration_ms, summary, created_at
     FROM public.audit_logs
     WHERE org_id = $1
     ORDER BY created_at DESC
     LIMIT $2`;
  assertQueryIncludesOrgFilter(sql, "queryAuditLogs.select");
  const rows = await runSql(sql, [orgId, safeLimit]);
  return rows.map((r) => ({
    auditId: String(r.audit_id),
    orgId: String(r.org_id),
    userId: String(r.user_id),
    actorRole: String(r.actor_role),
    toolName: String(r.tool_name),
    outcome: String(r.outcome) as AuditLogEntry["outcome"],
    durationMs: Number(r.duration_ms ?? 0),
    summary: String(r.summary),
    createdAt: String(r.created_at),
  }));
}
