import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
  type WorkflowStepConfig,
} from "cloudflare:workers";
import { resolveTenantContext, type AuthEnv } from "./auth";
import {
  INACTIVE_SUBSCRIPTION_STATUSES,
  assertQueryIncludesOrgFilter,
  forTenant,
  getCompanySubscription,
  type DbEnv,
  type SqlRunner,
} from "./db";
import { traceSpan } from "./observability";
import type { TenantEnvelope, TenantTier } from "./tenant";

export const SALES_REPORT_WORKFLOW_NAME = "learn-mcp-step-20-generate-sales-report";
export const REPORT_APPROVAL_EVENT_TYPE = "report-approval";
export const TASK_INPUT_UPDATE_EVENT_TYPE = "task-input-update";
export const REPORT_PAGE_SIZE = 100;
export const REPORT_APPROVAL_TIMEOUT = "7 days";
export const TASK_INPUT_TIMEOUT = "24 hours";
export const REPORT_STARTER_ROLES = new Set(["owner", "admin", "member"]);
export const REPORT_APPROVER_ROLES = new Set(["owner", "admin"]);

export interface SalesReportWorkflowParams {
  envelope: TenantEnvelope;
  reportYear: number;
  spanMonths?: number;
  requireManagerApproval?: boolean;
  approvalTimeout?: WorkflowSleepDuration;
  inputTimeout?: WorkflowSleepDuration;
}

export interface ReportApprovalEventPayload {
  approvedByUserId: string;
  approvedByRole: string;
  decision: "approve" | "reject";
  note?: string;
}

export interface TaskInputUpdateEventPayload {
  confirmed: boolean;
  respondedByUserId: string;
  respondedByOrgId: string;
}

export interface ReportOrderLineRow {
  orderId: string;
  orderDate: string;
  customerId: string;
  customerName: string;
  productId: string;
  productName: string;
  quantity: number;
  lineRevenue: number;
}

export interface SalesReportSummary {
  reportYear: number;
  startDate?: string;
  endDate?: string;
  spanMonths?: number;
  totalOrders: number;
  totalUnits: number;
  totalRevenue: number;
  byMonth: Array<{ month: string; orders: number; units: number; revenue: number }>;
  topProducts: Array<{ productId: string; productName: string; units: number; revenue: number }>;
  topCustomers: Array<{ customerId: string; customerName: string; orders: number; revenue: number }>;
}

export interface ElicitationInputRequest {
  method: "elicitation/create";
  params: {
    mode: "form";
    message: string;
    requestedSchema: {
      type: "object";
      properties: Record<string, unknown>;
      required: string[];
    };
  };
}

export interface ReportStatusRecord {
  orgId: string;
  runId: string;
  startedByUserId: string;
  reportYear: number;
  startDate: string | null;
  endDate: string | null;
  spanMonths: number;
  status:
    | "queued"
    | "computing"
    | "input_required"
    | "awaiting_approval"
    | "published"
    | "rejected"
    | "refused"
    | "cancelled"
    | "timed_out"
    | "failed";
  currentStep: string;
  progressPct: number;
  stageLabel: string;
  workflowEngineStatus: string | null;
  rowCount: number;
  summary: SalesReportSummary | null;
  inputRequests: ElicitationInputRequest[] | null;
  requestState: string | null;
  requestStateNonce: string | null;
  approvedByUserId: string | null;
  refusalReason: string | null;
  cancelledReason: string | null;
  errorReason: string | null;
  createdAt: string;
  updatedAt: string;
  publishedAt: string | null;
}

export interface TaskRequestStateClaims {
  orgId: string;
  userId: string;
  taskId: string;
  nonce: string;
  exp: number;
}

export interface WorkflowStepRunner {
  do<T>(name: string, fn: () => Promise<T>): Promise<T>;
  do<T>(name: string, config: WorkflowStepConfig, fn: () => Promise<T>): Promise<T>;
  waitForEvent<T = unknown>(
    name: string,
    options: { type: string; timeout?: WorkflowSleepDuration }
  ): Promise<{ payload: T; timestamp?: Date; type?: string }>;
}

const DB_STEP_CONFIG: WorkflowStepConfig = {
  retries: {
    limit: 3,
    delay: "2 seconds",
    backoff: "exponential",
  },
  timeout: "30 seconds",
};

function roundMoney(n: number): number {
  return Math.round(n * 100) / 100;
}

function isWaitTimeoutError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return /timed?\s*out|timeout/i.test(err.name) || /timed?\s*out|timeout/i.test(err.message);
}

/**
 * Computes `[startDate, endDate]` (`YYYY-MM-DD`) ending on Dec 31 of `endYear` covering `spanMonths`.
 */
export function resolveReportDateRange(
  endYear: number,
  spanMonths = 12
): { startDate: string; endDate: string; spanMonths: number } {
  const clampedSpan = Math.max(1, Math.min(120, Math.trunc(spanMonths)));
  const endDate = `${endYear}-12-31`;
  // Start month is (endYear * 12 + 11) - (clampedSpan - 1) zero-indexed from year 0
  const endMonthIndex = endYear * 12 + 11;
  const startMonthIndex = endMonthIndex - (clampedSpan - 1);
  const startYear = Math.floor(startMonthIndex / 12);
  const startMonth = (startMonthIndex % 12) + 1;
  const startDate = `${startYear}-${String(startMonth).padStart(2, "0")}-01`;
  return { startDate, endDate, spanMonths: clampedSpan };
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function fromBase64Url(encoded: string): Uint8Array {
  const padded = encoded.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((encoded.length + 3) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function timingSafeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

async function importHmacKey(secret: string): Promise<CryptoKey> {
  if (!secret || secret.trim().length < 16) {
    throw new Error("Task requestState signing secret (BETTER_AUTH_SECRET) is not configured.");
  }
  const raw = new TextEncoder().encode(secret);
  return crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
    "verify",
  ]);
}

/**
 * Seals `requestState` with HMAC-SHA256 bound to `(orgId, userId, taskId, nonce, exp)` so a client
 * echoing `requestState` on `tasks/update` cannot tamper with identity or reuse across companies.
 */
export async function sealTaskRequestState(
  secret: string,
  claims: Omit<TaskRequestStateClaims, "exp">,
  ttlMs = 24 * 60 * 60 * 1000
): Promise<string> {
  const payloadObj: TaskRequestStateClaims = {
    ...claims,
    exp: Date.now() + ttlMs,
  };
  const payloadB64 = toBase64Url(new TextEncoder().encode(JSON.stringify(payloadObj)));
  const key = await importHmacKey(secret);
  const sigBuf = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payloadB64));
  const sigB64 = toBase64Url(new Uint8Array(sigBuf));
  return `${payloadB64}.${sigB64}`;
}

/**
 * Verifies HMAC signature, expiry, and exact `(orgId, userId, taskId, expectedNonce)` match.
 */
export async function verifyTaskRequestState(
  secret: string,
  token: string,
  expected: { orgId: string; userId: string; taskId: string; nonce?: string | null }
): Promise<{ ok: true; claims: TaskRequestStateClaims } | { ok: false; error: string }> {
  const parts = token.split(".");
  if (parts.length !== 2) {
    return { ok: false, error: "Malformed requestState token." };
  }
  const [payloadB64, sigB64] = parts;
  let providedSig: Uint8Array;
  try {
    providedSig = fromBase64Url(sigB64);
  } catch {
    return { ok: false, error: "Invalid requestState signature encoding." };
  }

  const key = await importHmacKey(secret);
  const expectedSig = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payloadB64))
  );
  if (!timingSafeEqualBytes(providedSig, expectedSig)) {
    return { ok: false, error: "Invalid requestState signature." };
  }

  let claims: TaskRequestStateClaims;
  try {
    claims = JSON.parse(new TextDecoder().decode(fromBase64Url(payloadB64))) as TaskRequestStateClaims;
  } catch {
    return { ok: false, error: "Corrupted requestState payload." };
  }

  if (Date.now() > claims.exp) {
    return { ok: false, error: "Expired requestState token." };
  }
  if (claims.orgId !== expected.orgId || claims.userId !== expected.userId || claims.taskId !== expected.taskId) {
    return { ok: false, error: "Forbidden: requestState belongs to a different user, company, or task." };
  }
  if (expected.nonce && claims.nonce !== expected.nonce) {
    return { ok: false, error: "Stale requestState nonce for this task." };
  }
  return { ok: true, claims };
}

export function buildLargeReportInputRequests(
  spanMonths: number,
  startDate: string,
  endDate: string,
  estimatedRows: number
): ElicitationInputRequest[] {
  return [
    {
      method: "elicitation/create",
      params: {
        mode: "form",
        message:
          `This ${spanMonths}-month sales report (${startDate} to ${endDate}) covers ` +
          `${estimatedRows} order line item(s), which exceeds the standard 12-month window. Confirm to continue running it?`,
        requestedSchema: {
          type: "object",
          properties: {
            confirmLargeReport: {
              type: "boolean",
              title: "Confirm multi-year report",
              description: `Run the ${spanMonths}-month report (${estimatedRows} line items)`,
              default: true,
            },
          },
          required: ["confirmLargeReport"],
        },
      },
    },
  ];
}

async function resolveOrgTierFromD1(env: Pick<AuthEnv, "DB">, orgId: string): Promise<TenantTier> {
  if (!env.DB) return "shared";
  const orgRow = await env.DB.prepare("SELECT metadata FROM organization WHERE id = ?")
    .bind(orgId)
    .first<{ metadata: string | null }>();
  if (orgRow?.metadata) {
    try {
      const parsed = JSON.parse(orgRow.metadata) as { tier?: string };
      if (parsed.tier === "enterprise") return "enterprise";
    } catch {
      // default shared
    }
  }
  return "shared";
}

/**
 * Inserts the initial `queued` record into `public.reports` idempotently.
 */
export async function createReportRunRecord(
  runSql: SqlRunner,
  orgId: string,
  userId: string,
  runId: string,
  reportYear: number,
  spanMonths = 12
): Promise<void> {
  const { startDate, endDate, spanMonths: normalizedSpan } = resolveReportDateRange(reportYear, spanMonths);
  const sql = `INSERT INTO public.reports (
       org_id, run_id, started_by_user_id, report_year, start_date, end_date, span_months,
       status, current_step, progress_pct, stage_label
     )
     VALUES ($1, $2, $3, $4, $5::date, $6::date, $7, 'queued', 'queued', 5, 'Queued report job')
     ON CONFLICT (org_id, run_id) DO NOTHING`;
  assertQueryIncludesOrgFilter(sql, "createReportRunRecord");
  await runSql(sql, [orgId, runId, userId, reportYear, startDate, endDate, normalizedSpan]);
}

/**
 * Marks a task/report run as `cancelled` within the caller's company.
 */
export async function cancelReportRunRecord(
  runSql: SqlRunner,
  orgId: string,
  runId: string,
  reason: string
): Promise<void> {
  const sql = `UPDATE public.reports
     SET status = CASE WHEN status IN ('published', 'refused', 'rejected') THEN status ELSE 'cancelled' END,
         current_step = CASE WHEN status IN ('published', 'refused', 'rejected') THEN current_step ELSE 'cancelled' END,
         progress_pct = 100,
         stage_label = 'Cancelled',
         cancelled_reason = $3,
         input_requests_json = NULL,
         request_state_nonce = NULL,
         updated_at = NOW()
     WHERE org_id = $1 AND run_id = $2`;
  assertQueryIncludesOrgFilter(sql, "cancelReportRunRecord");
  await runSql(sql, [orgId, runId, reason]);
}

/**
 * Computes monthly totals, top products, and top customers from deterministically ordered order lines.
 */
export function computeSalesReportSummary(
  reportYear: number,
  rows: ReportOrderLineRow[],
  startDate?: string,
  endDate?: string,
  spanMonths?: number
): SalesReportSummary {
  const orderIds = new Set<string>();
  const monthMap = new Map<string, { orderIds: Set<string>; units: number; revenue: number }>();
  const productMap = new Map<string, { productId: string; productName: string; units: number; revenue: number }>();
  const customerMap = new Map<
    string,
    { customerId: string; customerName: string; orderIds: Set<string>; revenue: number }
  >();

  let totalUnits = 0;
  let totalRevenue = 0;

  for (const row of rows) {
    orderIds.add(row.orderId);
    totalUnits += row.quantity;
    totalRevenue += row.lineRevenue;

    const month = row.orderDate.slice(0, 7);
    const mEntry = monthMap.get(month) ?? { orderIds: new Set<string>(), units: 0, revenue: 0 };
    mEntry.orderIds.add(row.orderId);
    mEntry.units += row.quantity;
    mEntry.revenue += row.lineRevenue;
    monthMap.set(month, mEntry);

    const pEntry = productMap.get(row.productId) ?? {
      productId: row.productId,
      productName: row.productName,
      units: 0,
      revenue: 0,
    };
    pEntry.units += row.quantity;
    pEntry.revenue += row.lineRevenue;
    productMap.set(row.productId, pEntry);

    const cEntry = customerMap.get(row.customerId) ?? {
      customerId: row.customerId,
      customerName: row.customerName,
      orderIds: new Set<string>(),
      revenue: 0,
    };
    cEntry.orderIds.add(row.orderId);
    cEntry.revenue += row.lineRevenue;
    customerMap.set(row.customerId, cEntry);
  }

  return {
    reportYear,
    ...(startDate ? { startDate } : {}),
    ...(endDate ? { endDate } : {}),
    ...(spanMonths ? { spanMonths } : {}),
    totalOrders: orderIds.size,
    totalUnits,
    totalRevenue: roundMoney(totalRevenue),
    byMonth: Array.from(monthMap.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([month, m]) => ({
        month,
        orders: m.orderIds.size,
        units: m.units,
        revenue: roundMoney(m.revenue),
      })),
    topProducts: Array.from(productMap.values())
      .sort((a, b) => b.revenue - a.revenue || a.productId.localeCompare(b.productId))
      .slice(0, 10)
      .map((p) => ({ ...p, revenue: roundMoney(p.revenue) })),
    topCustomers: Array.from(customerMap.values())
      .sort((a, b) => b.revenue - a.revenue || a.customerId.localeCompare(b.customerId))
      .slice(0, 10)
      .map((c) => ({
        customerId: c.customerId,
        customerName: c.customerName,
        orders: c.orderIds.size,
        revenue: roundMoney(c.revenue),
      })),
  };
}

async function countSalesLinesInRange(
  env: AuthEnv & DbEnv,
  orgId: string,
  tier: TenantTier,
  startDate: string,
  endDate: string,
  sqlRunnerOverride?: SqlRunner
): Promise<number> {
  return forTenant(
    env,
    { orgId, tier },
    async (runSql) => {
      const sql = `SELECT COUNT(*)::int AS line_count
         FROM public.orders o
         JOIN public.order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
         WHERE o.org_id = $1
           AND o.status <> 'cancelled'
           AND o.order_date >= $2::date
           AND o.order_date <= $3::date`;
      assertQueryIncludesOrgFilter(sql, "countSalesLinesInRange");
      const rows = await runSql(sql, [orgId, startDate, endDate]);
      return Number(rows[0]?.line_count ?? 0);
    },
    sqlRunnerOverride
  );
}

/**
 * Queries one deterministic page of non-cancelled sales line items for `[startDate, endDate]` under Forced RLS.
 */
async function fetchSalesReportPage(
  env: AuthEnv & DbEnv,
  orgId: string,
  tier: TenantTier,
  startDate: string,
  endDate: string,
  offset: number,
  limit: number,
  sqlRunnerOverride?: SqlRunner
): Promise<ReportOrderLineRow[]> {
  return forTenant(
    env,
    { orgId, tier },
    async (runSql) => {
      const sql = `SELECT
           o.order_id,
           TO_CHAR(o.order_date, 'YYYY-MM-DD') AS order_date,
           o.customer_id,
           c.name AS customer_name,
           oi.product_id,
           p.name AS product_name,
           oi.quantity::int AS quantity,
           (oi.quantity * oi.unit_price)::float AS line_revenue
         FROM public.orders o
         JOIN public.order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
         JOIN public.customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
         JOIN public.products p ON p.org_id = o.org_id AND p.product_id = oi.product_id
         WHERE o.org_id = $1
           AND o.status <> 'cancelled'
           AND o.order_date >= $2::date
           AND o.order_date <= $3::date
         ORDER BY o.order_date ASC, o.order_id ASC, oi.line_no ASC
         LIMIT $4 OFFSET $5`;
      assertQueryIncludesOrgFilter(sql, "fetchSalesReportPage");
      const rows = await runSql(sql, [orgId, startDate, endDate, limit, offset]);
      return rows.map((r) => ({
        orderId: String(r.order_id),
        orderDate: String(r.order_date),
        customerId: String(r.customer_id),
        customerName: String(r.customer_name),
        productId: String(r.product_id),
        productName: String(r.product_name),
        quantity: Number(r.quantity),
        lineRevenue: Number(r.line_revenue),
      }));
    },
    sqlRunnerOverride
  );
}

async function updateReportProgress(
  env: AuthEnv & DbEnv,
  orgId: string,
  tier: TenantTier,
  runId: string,
  currentStep: string,
  progressPct: number,
  stageLabel: string,
  sqlRunnerOverride?: SqlRunner
): Promise<void> {
  await forTenant(
    env,
    { orgId, tier },
    async (runSql) => {
      const sql = `UPDATE public.reports
         SET status = CASE WHEN status IN ('queued', 'computing', 'input_required') THEN 'computing' ELSE status END,
             current_step = $3,
             progress_pct = $4,
             stage_label = $5,
             updated_at = NOW()
         WHERE org_id = $1 AND run_id = $2`;
      assertQueryIncludesOrgFilter(sql, "updateReportProgress");
      await runSql(sql, [orgId, runId, currentStep, progressPct, stageLabel]);
    },
    sqlRunnerOverride
  );
}

/**
 * Executes the durable `generate_sales_report` step sequence inside either Cloudflare Workflows
 * or an injected `WorkflowStepRunner` in tests. Supports:
 * - >12-month `input_required` confirmation gate (`step.waitForEvent("wait-for-task-input-update")`)
 * - Real per-step progress updates (`progress_pct` + `stage_label`)
 * - Optional Step 13 manager approval gate (`requireManagerApproval: true`) OR direct task completion (`false`)
 */
export async function executeSalesReportWorkflow(
  env: Partial<AuthEnv & DbEnv & { BETTER_AUTH_SECRET: string }>,
  runId: string,
  params: SalesReportWorkflowParams,
  step: WorkflowStepRunner,
  sqlRunnerOverride?: SqlRunner
): Promise<{
  runId: string;
  orgId: string;
  status: string;
  rowCount: number;
  refusalReason?: string | null;
  cancelledReason?: string | null;
}> {
  const { envelope, reportYear } = params;
  const { startDate, endDate, spanMonths } = resolveReportDateRange(reportYear, params.spanMonths ?? 12);
  const requireManagerApproval = params.requireManagerApproval ?? false;
  const approvalTimeout = params.approvalTimeout ?? REPORT_APPROVAL_TIMEOUT;
  const inputTimeout = params.inputTimeout ?? TASK_INPUT_TIMEOUT;

  if (!envelope?.orgId || !envelope?.userId || !runId) {
    return {
      runId,
      orgId: envelope?.orgId ?? "unknown",
      status: "refused",
      rowCount: 0,
      refusalReason: "Refused: missing TenantEnvelope or runId.",
    };
  }

  // Step 1: Verify starter in D1 at runtime and idempotently ensure the `reports` row is `computing`.
  const initResult = await step.do("init-report-record", DB_STEP_CONFIG, async () => {
    const starterAuth = await resolveTenantContext(env as AuthEnv, envelope.userId, envelope.orgId);
    if ("error" in starterAuth) {
      const reason = `Refused at workflow start: ${starterAuth.error}`;
      const fallbackTier = await resolveOrgTierFromD1(env as AuthEnv, envelope.orgId);
      await forTenant(
        env,
        { orgId: envelope.orgId, tier: fallbackTier },
        async (runSql) => {
          const refuseSql = `INSERT INTO public.reports (
               org_id, run_id, started_by_user_id, report_year, start_date, end_date, span_months,
               status, current_step, progress_pct, stage_label, refusal_reason
             )
             VALUES ($1, $2, $3, $4, $5::date, $6::date, $7, 'refused', 'refused', 100, 'Refused at start', $8)
             ON CONFLICT (org_id, run_id) DO UPDATE SET
               status = 'refused',
               current_step = 'refused',
               progress_pct = 100,
               stage_label = 'Refused at start',
               refusal_reason = EXCLUDED.refusal_reason,
               updated_at = NOW()`;
          assertQueryIncludesOrgFilter(refuseSql, "initReport.refuse");
          await runSql(refuseSql, [
            envelope.orgId,
            runId,
            envelope.userId,
            reportYear,
            startDate,
            endDate,
            spanMonths,
            reason,
          ]);
        },
        sqlRunnerOverride
      );
      return { ok: false as const, tier: fallbackTier, reason };
    }

    let planCanceledReason: string | null = null;
    await forTenant(
      env,
      { orgId: starterAuth.orgId, tier: starterAuth.tier },
      async (runSql) => {
        const sub = await getCompanySubscription(runSql, starterAuth.orgId);
        if (INACTIVE_SUBSCRIPTION_STATUSES.has(sub.status)) {
          planCanceledReason =
            `Refused at workflow start: company subscription status is '${sub.status}' — upgrade or reactivate your plan to run reports.`;
          const refuseSql = `INSERT INTO public.reports (
               org_id, run_id, started_by_user_id, report_year, start_date, end_date, span_months,
               status, current_step, progress_pct, stage_label, refusal_reason
             )
             VALUES ($1, $2, $3, $4, $5::date, $6::date, $7, 'refused', 'refused', 100, 'Subscription canceled', $8)
             ON CONFLICT (org_id, run_id) DO UPDATE SET
               status = 'refused',
               current_step = 'refused',
               progress_pct = 100,
               stage_label = 'Subscription canceled',
               refusal_reason = EXCLUDED.refusal_reason,
               updated_at = NOW()`;
          assertQueryIncludesOrgFilter(refuseSql, "initReport.refuseCanceled");
          await runSql(refuseSql, [
            starterAuth.orgId,
            runId,
            envelope.userId,
            reportYear,
            startDate,
            endDate,
            spanMonths,
            planCanceledReason,
          ]);
          return;
        }

        const upsertSql = `INSERT INTO public.reports (
             org_id, run_id, started_by_user_id, report_year, start_date, end_date, span_months,
             status, current_step, progress_pct, stage_label
           )
           VALUES ($1, $2, $3, $4, $5::date, $6::date, $7, 'computing', 'fetching_sales', 15, 'Verified company permissions')
           ON CONFLICT (org_id, run_id) DO UPDATE SET
             status = CASE
               WHEN public.reports.status IN ('queued', 'computing') THEN 'computing'
               ELSE public.reports.status
             END,
             current_step = CASE
               WHEN public.reports.status IN ('queued', 'computing') THEN 'fetching_sales'
               ELSE public.reports.current_step
             END,
             progress_pct = CASE
               WHEN public.reports.status IN ('queued', 'computing') THEN 15
               ELSE public.reports.progress_pct
             END,
             stage_label = CASE
               WHEN public.reports.status IN ('queued', 'computing') THEN 'Verified company permissions'
               ELSE public.reports.stage_label
             END,
             updated_at = NOW()`;
        assertQueryIncludesOrgFilter(upsertSql, "initReport.upsert");
        await runSql(upsertSql, [
          starterAuth.orgId,
          runId,
          envelope.userId,
          reportYear,
          startDate,
          endDate,
          spanMonths,
        ]);
      },
      sqlRunnerOverride
    );

    if (planCanceledReason) {
      return { ok: false as const, tier: starterAuth.tier, reason: planCanceledReason };
    }

    return { ok: true as const, tier: starterAuth.tier };
  });

  if (!initResult.ok) {
    return {
      runId,
      orgId: envelope.orgId,
      status: "refused",
      rowCount: 0,
      refusalReason: initResult.reason,
    };
  }

  // Step 1b: If report covers > 1 year (> 12 months), transition to `input_required` and wait for `tasks/update`.
  if (spanMonths > 12) {
    await step.do("prepare-large-report-confirmation", DB_STEP_CONFIG, async () => {
      const estimatedRows = await countSalesLinesInRange(
        env as AuthEnv & DbEnv,
        envelope.orgId,
        initResult.tier,
        startDate,
        endDate,
        sqlRunnerOverride
      );
      const nonce = crypto.randomUUID().replace(/-/g, "").slice(0, 16);
      const sealedState = await sealTaskRequestState(env.BETTER_AUTH_SECRET ?? "", {
        orgId: envelope.orgId,
        userId: envelope.userId,
        taskId: runId,
        nonce,
      });
      const inputRequests = buildLargeReportInputRequests(spanMonths, startDate, endDate, estimatedRows);

      await forTenant(
        env,
        { orgId: envelope.orgId, tier: initResult.tier },
        async (runSql) => {
          const sql = `UPDATE public.reports
             SET status = 'input_required',
                 current_step = 'awaiting_large_report_confirmation',
                 progress_pct = 20,
                 stage_label = 'Confirmation required for multi-year report',
                 input_requests_json = $3::jsonb,
                 request_state_nonce = $4,
                 updated_at = NOW()
             WHERE org_id = $1 AND run_id = $2`;
          assertQueryIncludesOrgFilter(sql, "prepareLargeReportInput");
          await runSql(sql, [
            envelope.orgId,
            runId,
            JSON.stringify({ requests: inputRequests, requestState: sealedState }),
            nonce,
          ]);
        },
        sqlRunnerOverride
      );
    });

    let inputEvent: { payload: TaskInputUpdateEventPayload };
    try {
      inputEvent = await step.waitForEvent<TaskInputUpdateEventPayload>("wait-for-task-input-update", {
        type: TASK_INPUT_UPDATE_EVENT_TYPE,
        timeout: inputTimeout,
      });
    } catch (err) {
      if (isWaitTimeoutError(err)) {
        const reason = `Cancelled: confirmation in input_required timed out after ${String(inputTimeout)}.`;
        await step.do("mark-input-timed-out", DB_STEP_CONFIG, async () => {
          const currentTier = await resolveOrgTierFromD1(env as AuthEnv, envelope.orgId);
          await forTenant(
            env,
            { orgId: envelope.orgId, tier: currentTier },
            (runSql) => cancelReportRunRecord(runSql, envelope.orgId, runId, reason),
            sqlRunnerOverride
          );
        });
        return {
          runId,
          orgId: envelope.orgId,
          status: "cancelled",
          rowCount: 0,
          cancelledReason: reason,
        };
      }
      throw err;
    }

    const inputCheck = await step.do("verify-task-input-confirmation", DB_STEP_CONFIG, async () => {
      const currentTier = await resolveOrgTierFromD1(env as AuthEnv, envelope.orgId);
      const starterAuth = await resolveTenantContext(env as AuthEnv, envelope.userId, envelope.orgId);
      const payload = inputEvent.payload;

      if ("error" in starterAuth) {
        const reason = `Cancelled after input_required: starter '${envelope.userId}' is no longer a member (${starterAuth.error}).`;
        await forTenant(
          env,
          { orgId: envelope.orgId, tier: currentTier },
          (runSql) => cancelReportRunRecord(runSql, envelope.orgId, runId, reason),
          sqlRunnerOverride
        );
        return { proceed: false as const, reason };
      }

      if (payload?.respondedByOrgId !== envelope.orgId || payload?.respondedByUserId !== envelope.userId) {
        const reason = "Cancelled: confirmation arrived from a different user or company.";
        await forTenant(
          env,
          { orgId: starterAuth.orgId, tier: starterAuth.tier },
          (runSql) => cancelReportRunRecord(runSql, envelope.orgId, runId, reason),
          sqlRunnerOverride
        );
        return { proceed: false as const, reason };
      }

      if (!payload?.confirmed) {
        const reason = "Cancelled: user declined confirmation for the multi-year report.";
        await forTenant(
          env,
          { orgId: starterAuth.orgId, tier: starterAuth.tier },
          (runSql) => cancelReportRunRecord(runSql, envelope.orgId, runId, reason),
          sqlRunnerOverride
        );
        return { proceed: false as const, reason };
      }

      await forTenant(
        env,
        { orgId: starterAuth.orgId, tier: starterAuth.tier },
        async (runSql) => {
          const sql = `UPDATE public.reports
             SET status = 'computing',
                 current_step = 'fetching_sales',
                 progress_pct = 30,
                 stage_label = 'Confirmed multi-year report; loading sales pages',
                 input_requests_json = NULL,
                 request_state_nonce = NULL,
                 updated_at = NOW()
             WHERE org_id = $1 AND run_id = $2`;
          assertQueryIncludesOrgFilter(sql, "resumeAfterTaskInput");
          await runSql(sql, [envelope.orgId, runId]);
        },
        sqlRunnerOverride
      );

      return { proceed: true as const };
    });

    if (!inputCheck.proceed) {
      return {
        runId,
        orgId: envelope.orgId,
        status: "cancelled",
        rowCount: 0,
        cancelledReason: inputCheck.reason,
      };
    }
  }

  // Step 2+: Read sales data in deterministic 100-row pages with real progress updates.
  const allRows: ReportOrderLineRow[] = [];
  for (let page = 0; page < 50; page++) {
    const pageRows = await step.do(`fetch-sales-page-${page + 1}`, DB_STEP_CONFIG, async () => {
      const pct = Math.min(75, 35 + page * 10);
      await updateReportProgress(
        env as AuthEnv & DbEnv,
        envelope.orgId,
        initResult.tier,
        runId,
        `fetching_page_${page + 1}`,
        pct,
        `Reading sales page ${page + 1}`,
        sqlRunnerOverride
      );
      return fetchSalesReportPage(
        env as AuthEnv & DbEnv,
        envelope.orgId,
        initResult.tier,
        startDate,
        endDate,
        page * REPORT_PAGE_SIZE,
        REPORT_PAGE_SIZE,
        sqlRunnerOverride
      );
    });
    allRows.push(...pageRows);
    if (pageRows.length < REPORT_PAGE_SIZE) {
      break;
    }
  }

  // Step N: Compute monthly, product, and customer totals.
  const summary = await step.do("compute-report-totals", async () => {
    await updateReportProgress(
      env as AuthEnv & DbEnv,
      envelope.orgId,
      initResult.tier,
      runId,
      "computing_totals",
      85,
      "Computing monthly, product, and customer totals",
      sqlRunnerOverride
    );
    return computeSalesReportSummary(reportYear, allRows, startDate, endDate, spanMonths);
  });

  // If invoked via Step 14 Tasks directly (`requireManagerApproval === false`), finalize and complete cleanly!
  if (!requireManagerApproval) {
    return step.do("save-completed-task-report", DB_STEP_CONFIG, async () => {
      const currentTier = await resolveOrgTierFromD1(env as AuthEnv, envelope.orgId);
      const starterAuth = await resolveTenantContext(env as AuthEnv, envelope.userId, envelope.orgId);
      if ("error" in starterAuth) {
        const reason = `Refused before completing report: ${starterAuth.error}`;
        await forTenant(
          env,
          { orgId: envelope.orgId, tier: currentTier },
          async (runSql) => {
            const sql = `UPDATE public.reports
               SET status = 'refused',
                   current_step = 'refused',
                   progress_pct = 100,
                   stage_label = 'Refused before completion',
                   refusal_reason = $3,
                   updated_at = NOW()
               WHERE org_id = $1 AND run_id = $2`;
            assertQueryIncludesOrgFilter(sql, "completeTaskReport.refuse");
            await runSql(sql, [envelope.orgId, runId, reason]);
          },
          sqlRunnerOverride
        );
        return { runId, orgId: envelope.orgId, status: "refused", rowCount: allRows.length, refusalReason: reason };
      }

      let canceledReason: string | null = null;
      await forTenant(
        env,
        { orgId: starterAuth.orgId, tier: starterAuth.tier },
        async (runSql) => {
          const sub = await getCompanySubscription(runSql, starterAuth.orgId);
          if (INACTIVE_SUBSCRIPTION_STATUSES.has(sub.status)) {
            canceledReason =
              `Refused before completion: subscription became '${sub.status}' while this report was queued/running.`;
            const refuseSql = `UPDATE public.reports
               SET status = 'refused',
                   current_step = 'refused',
                   progress_pct = 100,
                   stage_label = 'Subscription canceled',
                   refusal_reason = $3,
                   updated_at = NOW()
               WHERE org_id = $1 AND run_id = $2`;
            assertQueryIncludesOrgFilter(refuseSql, "completeTaskReport.refuseCanceled");
            await runSql(refuseSql, [starterAuth.orgId, runId, canceledReason]);
            return;
          }

          const saveSql = `UPDATE public.reports
             SET status = 'published',
                 current_step = 'completed',
                 progress_pct = 100,
                 stage_label = 'Completed',
                 row_count = $3,
                 summary_json = $4::jsonb,
                 approved_by_user_id = COALESCE(approved_by_user_id, $5),
                 refusal_reason = NULL,
                 published_at = COALESCE(published_at, NOW()),
                 updated_at = NOW()
             WHERE org_id = $1 AND run_id = $2`;
          assertQueryIncludesOrgFilter(saveSql, "completeTaskReport.save");
          await runSql(saveSql, [
            starterAuth.orgId,
            runId,
            allRows.length,
            JSON.stringify(summary),
            envelope.userId,
          ]);
        },
        sqlRunnerOverride
      );

      if (canceledReason) {
        return {
          runId,
          orgId: envelope.orgId,
          status: "refused",
          rowCount: allRows.length,
          refusalReason: canceledReason,
        };
      }

      return { runId, orgId: envelope.orgId, status: "published", rowCount: allRows.length, refusalReason: null };
    });
  }

  // Step N+1 (Step 13 approval fallback path): Save computed draft report (`awaiting_approval`).
  await step.do("save-report-awaiting-approval", DB_STEP_CONFIG, async () => {
    const currentTier = await resolveOrgTierFromD1(env as AuthEnv, envelope.orgId);
    await forTenant(
      env,
      { orgId: envelope.orgId, tier: currentTier },
      async (runSql) => {
        const saveSql = `UPDATE public.reports
           SET status = 'awaiting_approval',
               current_step = 'awaiting_approval',
               progress_pct = 92,
               stage_label = 'Waiting for manager approval',
               row_count = $3,
               summary_json = $4::jsonb,
               updated_at = NOW()
           WHERE org_id = $1 AND run_id = $2`;
        assertQueryIncludesOrgFilter(saveSql, "saveReportDraft");
        await runSql(saveSql, [envelope.orgId, runId, allRows.length, JSON.stringify(summary)]);
      },
      sqlRunnerOverride
    );
  });

  // Step N+2: Hibernate at zero CPU until an admin calls `approve_report` (or timeout).
  let approvalEvent: { payload: ReportApprovalEventPayload };
  try {
    approvalEvent = await step.waitForEvent<ReportApprovalEventPayload>("wait-for-manager-approval", {
      type: REPORT_APPROVAL_EVENT_TYPE,
      timeout: approvalTimeout,
    });
  } catch (err) {
    if (isWaitTimeoutError(err)) {
      const reason = `Approval timed out after ${String(approvalTimeout)}. Start a new report run if still needed.`;
      await step.do("mark-approval-timed-out", DB_STEP_CONFIG, async () => {
        const currentTier = await resolveOrgTierFromD1(env as AuthEnv, envelope.orgId);
        await forTenant(
          env,
          { orgId: envelope.orgId, tier: currentTier },
          async (runSql) => {
            const timeoutSql = `UPDATE public.reports
               SET status = 'timed_out',
                   current_step = 'timed_out',
                   progress_pct = 100,
                   stage_label = 'Timed out waiting for approval',
                   refusal_reason = $3,
                   updated_at = NOW()
               WHERE org_id = $1 AND run_id = $2`;
            assertQueryIncludesOrgFilter(timeoutSql, "markReportTimedOut");
            await runSql(timeoutSql, [envelope.orgId, runId, reason]);
          },
          sqlRunnerOverride
        );
      });
      return { runId, orgId: envelope.orgId, status: "timed_out", rowCount: allRows.length, refusalReason: reason };
    }
    throw err;
  }

  // Step N+3: Right before publishing, re-check in D1 that approver is STILL admin AND starter is STILL a member.
  return step.do("publish-approved-report", DB_STEP_CONFIG, async () => {
    const payload = approvalEvent.payload;
    const approverId = payload?.approvedByUserId;
    const decision = payload?.decision === "reject" ? "reject" : "approve";

    const currentTier = await resolveOrgTierFromD1(env as AuthEnv, envelope.orgId);
    const approverAuth = approverId
      ? await resolveTenantContext(env as AuthEnv, approverId, envelope.orgId)
      : { error: "Missing approver user ID in approval event.", status: 403 as const };

    if ("error" in approverAuth) {
      const reason = `Refused before publishing: ${approverAuth.error}`;
      await forTenant(
        env,
        { orgId: envelope.orgId, tier: currentTier },
        async (runSql) => {
          const sql = `UPDATE public.reports
             SET status = 'refused',
                 current_step = 'refused',
                 progress_pct = 100,
                 stage_label = 'Refused before publishing',
                 refusal_reason = $3,
                 updated_at = NOW()
             WHERE org_id = $1 AND run_id = $2`;
          assertQueryIncludesOrgFilter(sql, "publishReport.approverMissing");
          await runSql(sql, [envelope.orgId, runId, reason]);
        },
        sqlRunnerOverride
      );
      return { runId, orgId: envelope.orgId, status: "refused", rowCount: allRows.length, refusalReason: reason };
    }

    if (!REPORT_APPROVER_ROLES.has(approverAuth.role)) {
      const reason = `Refused before publishing: approver '${approverId}' was demoted to role '${approverAuth.role}' and may no longer publish reports.`;
      await forTenant(
        env,
        { orgId: approverAuth.orgId, tier: approverAuth.tier },
        async (runSql) => {
          const sql = `UPDATE public.reports
             SET status = 'refused',
                 current_step = 'refused',
                 progress_pct = 100,
                 stage_label = 'Refused before publishing',
                 refusal_reason = $3,
                 updated_at = NOW()
             WHERE org_id = $1 AND run_id = $2`;
          assertQueryIncludesOrgFilter(sql, "publishReport.approverDemoted");
          await runSql(sql, [approverAuth.orgId, runId, reason]);
        },
        sqlRunnerOverride
      );
      return { runId, orgId: envelope.orgId, status: "refused", rowCount: allRows.length, refusalReason: reason };
    }

    const starterAuth = await resolveTenantContext(env as AuthEnv, envelope.userId, envelope.orgId);
    if ("error" in starterAuth) {
      const reason = `Refused before publishing: run starter '${envelope.userId}' is no longer an active member (${starterAuth.error}).`;
      await forTenant(
        env,
        { orgId: approverAuth.orgId, tier: approverAuth.tier },
        async (runSql) => {
          const sql = `UPDATE public.reports
             SET status = 'refused',
                 current_step = 'refused',
                 progress_pct = 100,
                 stage_label = 'Refused before publishing',
                 refusal_reason = $3,
                 updated_at = NOW()
             WHERE org_id = $1 AND run_id = $2`;
          assertQueryIncludesOrgFilter(sql, "publishReport.starterRemoved");
          await runSql(sql, [approverAuth.orgId, runId, reason]);
        },
        sqlRunnerOverride
      );
      return { runId, orgId: envelope.orgId, status: "refused", rowCount: allRows.length, refusalReason: reason };
    }

    if (decision === "reject") {
      const reason = payload.note?.trim() || "Rejected by company admin.";
      await forTenant(
        env,
        { orgId: approverAuth.orgId, tier: approverAuth.tier },
        async (runSql) => {
          const sql = `UPDATE public.reports
             SET status = 'rejected',
                 current_step = 'rejected',
                 progress_pct = 100,
                 stage_label = 'Rejected by admin',
                 approved_by_user_id = $3,
                 refusal_reason = $4,
                 updated_at = NOW()
             WHERE org_id = $1 AND run_id = $2`;
          assertQueryIncludesOrgFilter(sql, "publishReport.rejected");
          await runSql(sql, [approverAuth.orgId, runId, approverId, reason]);
        },
        sqlRunnerOverride
      );
      return { runId, orgId: envelope.orgId, status: "rejected", rowCount: allRows.length, refusalReason: reason };
    }

    let canceledReason: string | null = null;
    await forTenant(
      env,
      { orgId: approverAuth.orgId, tier: approverAuth.tier },
      async (runSql) => {
        const sub = await getCompanySubscription(runSql, approverAuth.orgId);
        if (INACTIVE_SUBSCRIPTION_STATUSES.has(sub.status)) {
          canceledReason =
            `Refused before publishing: subscription became '${sub.status}' while this report awaited approval.`;
          const refuseSql = `UPDATE public.reports
             SET status = 'refused',
                 current_step = 'refused',
                 progress_pct = 100,
                 stage_label = 'Subscription canceled',
                 refusal_reason = $3,
                 updated_at = NOW()
             WHERE org_id = $1 AND run_id = $2`;
          assertQueryIncludesOrgFilter(refuseSql, "publishReport.refuseCanceled");
          await runSql(refuseSql, [approverAuth.orgId, runId, canceledReason]);
          return;
        }

        const sql = `UPDATE public.reports
           SET status = 'published',
               current_step = 'published',
               progress_pct = 100,
               stage_label = 'Published',
               approved_by_user_id = $3,
               refusal_reason = NULL,
               published_at = COALESCE(published_at, NOW()),
               updated_at = NOW()
           WHERE org_id = $1 AND run_id = $2`;
        assertQueryIncludesOrgFilter(sql, "publishReport.published");
        await runSql(sql, [approverAuth.orgId, runId, approverId]);
      },
      sqlRunnerOverride
    );

    if (canceledReason) {
      return {
        runId,
        orgId: envelope.orgId,
        status: "refused",
        rowCount: allRows.length,
        refusalReason: canceledReason,
      };
    }

    return { runId, orgId: envelope.orgId, status: "published", rowCount: allRows.length, refusalReason: null };
  });
}

/**
 * Fetches a sales report run strictly within the caller's company (`org_id = $1`).
 */
export async function getReportRecordForOrg(
  runSql: SqlRunner,
  orgId: string,
  runId: string,
  workflowEngineStatus: string | null = null
): Promise<ReportStatusRecord | null> {
  const sql = `SELECT org_id, run_id, started_by_user_id, report_year,
            TO_CHAR(start_date, 'YYYY-MM-DD') AS start_date,
            TO_CHAR(end_date, 'YYYY-MM-DD') AS end_date,
            span_months, status, current_step, progress_pct, stage_label,
            row_count, summary_json, input_requests_json, request_state_nonce,
            approved_by_user_id, refusal_reason, cancelled_reason, error_reason,
            created_at, updated_at, published_at
     FROM public.reports
     WHERE org_id = $1 AND run_id = $2
     LIMIT 1`;
  assertQueryIncludesOrgFilter(sql, "getReportRecordForOrg");
  const rows = await runSql(sql, [orgId, runId]);
  if (rows.length === 0) return null;

  const r = rows[0];
  let parsedSummary: SalesReportSummary | null = null;
  if (r.summary_json) {
    parsedSummary =
      typeof r.summary_json === "string"
        ? (JSON.parse(r.summary_json) as SalesReportSummary)
        : (r.summary_json as SalesReportSummary);
  }

  let inputRequests: ElicitationInputRequest[] | null = null;
  let requestState: string | null = null;
  if (r.input_requests_json) {
    const rawInput =
      typeof r.input_requests_json === "string"
        ? (JSON.parse(r.input_requests_json) as { requests?: ElicitationInputRequest[]; requestState?: string } | ElicitationInputRequest[])
        : (r.input_requests_json as { requests?: ElicitationInputRequest[]; requestState?: string } | ElicitationInputRequest[]);
    if (Array.isArray(rawInput)) {
      inputRequests = rawInput;
    } else if (rawInput) {
      inputRequests = rawInput.requests ?? null;
      requestState = rawInput.requestState ?? null;
    }
  }

  return {
    orgId: String(r.org_id),
    runId: String(r.run_id),
    startedByUserId: String(r.started_by_user_id),
    reportYear: Number(r.report_year),
    startDate: r.start_date ? String(r.start_date) : null,
    endDate: r.end_date ? String(r.end_date) : null,
    spanMonths: Number(r.span_months ?? 12),
    status: String(r.status) as ReportStatusRecord["status"],
    currentStep: String(r.current_step),
    progressPct: Number(r.progress_pct ?? 0),
    stageLabel: String(r.stage_label ?? r.current_step ?? "Running"),
    workflowEngineStatus,
    rowCount: Number(r.row_count ?? 0),
    summary: parsedSummary,
    inputRequests,
    requestState,
    requestStateNonce: r.request_state_nonce ? String(r.request_state_nonce) : null,
    approvedByUserId: r.approved_by_user_id ? String(r.approved_by_user_id) : null,
    refusalReason: r.refusal_reason ? String(r.refusal_reason) : null,
    cancelledReason: r.cancelled_reason ? String(r.cancelled_reason) : null,
    errorReason: r.error_reason ? String(r.error_reason) : null,
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
    publishedAt: r.published_at ? String(r.published_at) : null,
  };
}

export class GenerateSalesReportWorkflow extends WorkflowEntrypoint<
  AuthEnv & DbEnv & { BETTER_AUTH_SECRET: string },
  SalesReportWorkflowParams
> {
  async run(
    event: Readonly<WorkflowEvent<SalesReportWorkflowParams>>,
    step: WorkflowStep
  ): Promise<unknown> {
    const runId = event.instanceId;
    try {
      return await traceSpan(
        "workflow.sales_report",
        {
          "tenant.org_id": event.payload?.envelope?.orgId ?? "unknown",
          "workflow.run_id": runId,
          "workflow.span_months": event.payload?.spanMonths ?? 12,
        },
        () =>
          executeSalesReportWorkflow(
            this.env,
            runId,
            event.payload,
            step as unknown as WorkflowStepRunner
          )
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Workflow failed unexpectedly.";
      const orgId = event.payload?.envelope?.orgId;
      if (orgId && runId) {
        try {
          const tier = await resolveOrgTierFromD1(this.env, orgId);
          await forTenant(this.env, { orgId, tier }, async (runSql) => {
            const failSql = `UPDATE public.reports
               SET status = CASE WHEN status IN ('published', 'refused', 'rejected', 'cancelled') THEN status ELSE 'failed' END,
                   current_step = CASE WHEN status IN ('published', 'refused', 'rejected', 'cancelled') THEN current_step ELSE 'failed' END,
                   progress_pct = 100,
                   stage_label = 'Failed',
                   error_reason = $3,
                   updated_at = NOW()
               WHERE org_id = $1 AND run_id = $2`;
            assertQueryIncludesOrgFilter(failSql, "workflowCatch.markFailed");
            await runSql(failSql, [orgId, runId, msg]);
          });
        } catch {
          // Best-effort status persistence on fatal Workflow failure
        }
      }
      throw err;
    }
  }
}
