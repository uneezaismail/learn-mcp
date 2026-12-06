import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
  type WorkflowStepConfig,
} from "cloudflare:workers";
import { resolveTenantContext, type AuthEnv } from "./auth";
import { assertQueryIncludesOrgFilter, forTenant, type DbEnv, type SqlRunner } from "./db";
import type { TenantEnvelope, TenantTier } from "./tenant";

export const SALES_REPORT_WORKFLOW_NAME = "learn-mcp-step-13-generate-sales-report";
export const REPORT_APPROVAL_EVENT_TYPE = "report-approval";
export const REPORT_PAGE_SIZE = 100;
export const REPORT_APPROVAL_TIMEOUT = "7 days";
export const REPORT_STARTER_ROLES = new Set(["owner", "admin", "member"]);
export const REPORT_APPROVER_ROLES = new Set(["owner", "admin"]);

export interface SalesReportWorkflowParams {
  envelope: TenantEnvelope;
  reportYear: number;
  approvalTimeout?: WorkflowSleepDuration;
}

export interface ReportApprovalEventPayload {
  approvedByUserId: string;
  approvedByRole: string;
  decision: "approve" | "reject";
  note?: string;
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
  totalOrders: number;
  totalUnits: number;
  totalRevenue: number;
  byMonth: Array<{ month: string; orders: number; units: number; revenue: number }>;
  topProducts: Array<{ productId: string; productName: string; units: number; revenue: number }>;
  topCustomers: Array<{ customerId: string; customerName: string; orders: number; revenue: number }>;
}

export interface ReportStatusRecord {
  orgId: string;
  runId: string;
  startedByUserId: string;
  reportYear: number;
  status:
    | "queued"
    | "computing"
    | "awaiting_approval"
    | "published"
    | "rejected"
    | "refused"
    | "timed_out"
    | "failed";
  currentStep: string;
  workflowEngineStatus: string | null;
  rowCount: number;
  summary: SalesReportSummary | null;
  approvedByUserId: string | null;
  refusalReason: string | null;
  errorReason: string | null;
  createdAt: string;
  updatedAt: string;
  publishedAt: string | null;
}

export interface WorkflowStepRunner {
  do<T>(name: string, fn: () => Promise<T>): Promise<T>;
  do<T>(
    name: string,
    config: WorkflowStepConfig,
    fn: () => Promise<T>
  ): Promise<T>;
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
  reportYear: number
): Promise<void> {
  const sql = `INSERT INTO public.reports (org_id, run_id, started_by_user_id, report_year, status, current_step)
     VALUES ($1, $2, $3, $4, 'queued', 'queued')
     ON CONFLICT (org_id, run_id) DO NOTHING`;
  assertQueryIncludesOrgFilter(sql, "createReportRunRecord");
  await runSql(sql, [orgId, runId, userId, reportYear]);
}

/**
 * Computes monthly totals, top products, and top customers from deterministically ordered order lines.
 */
export function computeSalesReportSummary(
  reportYear: number,
  rows: ReportOrderLineRow[]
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

/**
 * Queries one deterministic page of completed/pending sales line items for `reportYear` under Forced RLS.
 */
async function fetchSalesReportPage(
  env: AuthEnv & DbEnv,
  orgId: string,
  tier: TenantTier,
  reportYear: number,
  offset: number,
  limit: number,
  sqlRunnerOverride?: SqlRunner
): Promise<ReportOrderLineRow[]> {
  const startDate = `${reportYear}-01-01`;
  const endDate = `${reportYear}-12-31`;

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

/**
 * Executes the durable `generate_sales_report` step sequence inside either Cloudflare Workflows
 * or an injected `WorkflowStepRunner` in tests.
 */
export async function executeSalesReportWorkflow(
  env: AuthEnv & DbEnv,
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
}> {
  const { envelope, reportYear } = params;
  const approvalTimeout = params.approvalTimeout ?? REPORT_APPROVAL_TIMEOUT;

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
    const starterAuth = await resolveTenantContext(env, envelope.userId, envelope.orgId);
    if ("error" in starterAuth) {
      const reason = `Refused at workflow start: ${starterAuth.error}`;
      const fallbackTier = await resolveOrgTierFromD1(env, envelope.orgId);
      await forTenant(
        env,
        { orgId: envelope.orgId, tier: fallbackTier },
        async (runSql) => {
          const refuseSql = `INSERT INTO public.reports (org_id, run_id, started_by_user_id, report_year, status, current_step, refusal_reason)
             VALUES ($1, $2, $3, $4, 'refused', 'refused', $5)
             ON CONFLICT (org_id, run_id) DO UPDATE SET
               status = 'refused',
               current_step = 'refused',
               refusal_reason = EXCLUDED.refusal_reason,
               updated_at = NOW()`;
          assertQueryIncludesOrgFilter(refuseSql, "initReport.refuse");
          await runSql(refuseSql, [envelope.orgId, runId, envelope.userId, reportYear, reason]);
        },
        sqlRunnerOverride
      );
      return { ok: false as const, tier: fallbackTier, reason };
    }

    await forTenant(
      env,
      { orgId: starterAuth.orgId, tier: starterAuth.tier },
      async (runSql) => {
        const upsertSql = `INSERT INTO public.reports (org_id, run_id, started_by_user_id, report_year, status, current_step)
           VALUES ($1, $2, $3, $4, 'computing', 'fetching_sales')
           ON CONFLICT (org_id, run_id) DO UPDATE SET
             status = CASE
               WHEN public.reports.status IN ('queued', 'computing') THEN 'computing'
               ELSE public.reports.status
             END,
             current_step = CASE
               WHEN public.reports.status IN ('queued', 'computing') THEN 'fetching_sales'
               ELSE public.reports.current_step
             END,
             updated_at = NOW()`;
        assertQueryIncludesOrgFilter(upsertSql, "initReport.upsert");
        await runSql(upsertSql, [starterAuth.orgId, runId, envelope.userId, reportYear]);
      },
      sqlRunnerOverride
    );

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

  // Step 2+: Read a year of sales data in deterministic pages so large years resume cleanly per page.
  const allRows: ReportOrderLineRow[] = [];
  for (let page = 0; page < 50; page++) {
    const pageRows = await step.do(`fetch-sales-page-${page + 1}`, DB_STEP_CONFIG, async () =>
      fetchSalesReportPage(
        env,
        envelope.orgId,
        initResult.tier,
        reportYear,
        page * REPORT_PAGE_SIZE,
        REPORT_PAGE_SIZE,
        sqlRunnerOverride
      )
    );
    allRows.push(...pageRows);
    if (pageRows.length < REPORT_PAGE_SIZE) {
      break;
    }
  }

  // Step N: Compute monthly, product, and customer totals.
  const summary = await step.do("compute-report-totals", async () =>
    computeSalesReportSummary(reportYear, allRows)
  );

  // Step N+1: Save computed draft report to Neon (`awaiting_approval`), idempotently keyed by (org_id, run_id).
  await step.do("save-report-awaiting-approval", DB_STEP_CONFIG, async () => {
    const currentTier = await resolveOrgTierFromD1(env, envelope.orgId);
    await forTenant(
      env,
      { orgId: envelope.orgId, tier: currentTier },
      async (runSql) => {
        const saveSql = `UPDATE public.reports
           SET status = 'awaiting_approval',
               current_step = 'awaiting_approval',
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
        const currentTier = await resolveOrgTierFromD1(env, envelope.orgId);
        await forTenant(
          env,
          { orgId: envelope.orgId, tier: currentTier },
          async (runSql) => {
            const timeoutSql = `UPDATE public.reports
               SET status = 'timed_out',
                   current_step = 'timed_out',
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

    const currentTier = await resolveOrgTierFromD1(env, envelope.orgId);
    const approverAuth = approverId
      ? await resolveTenantContext(env, approverId, envelope.orgId)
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

    const starterAuth = await resolveTenantContext(env, envelope.userId, envelope.orgId);
    if ("error" in starterAuth) {
      const reason = `Refused before publishing: run starter '${envelope.userId}' is no longer an active member (${starterAuth.error}).`;
      await forTenant(
        env,
        { orgId: approverAuth.orgId, tier: approverAuth.tier },
        async (runSql) => {
          const sql = `UPDATE public.reports
             SET status = 'refused',
                 current_step = 'refused',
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

    await forTenant(
      env,
      { orgId: approverAuth.orgId, tier: approverAuth.tier },
      async (runSql) => {
        const sql = `UPDATE public.reports
           SET status = 'published',
               current_step = 'published',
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
  const sql = `SELECT org_id, run_id, started_by_user_id, report_year, status, current_step,
            row_count, summary_json, approved_by_user_id, refusal_reason, error_reason,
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

  return {
    orgId: String(r.org_id),
    runId: String(r.run_id),
    startedByUserId: String(r.started_by_user_id),
    reportYear: Number(r.report_year),
    status: String(r.status) as ReportStatusRecord["status"],
    currentStep: String(r.current_step),
    workflowEngineStatus,
    rowCount: Number(r.row_count ?? 0),
    summary: parsedSummary,
    approvedByUserId: r.approved_by_user_id ? String(r.approved_by_user_id) : null,
    refusalReason: r.refusal_reason ? String(r.refusal_reason) : null,
    errorReason: r.error_reason ? String(r.error_reason) : null,
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
    publishedAt: r.published_at ? String(r.published_at) : null,
  };
}

export class GenerateSalesReportWorkflow extends WorkflowEntrypoint<
  AuthEnv & DbEnv,
  SalesReportWorkflowParams
> {
  async run(
    event: Readonly<WorkflowEvent<SalesReportWorkflowParams>>,
    step: WorkflowStep
  ): Promise<unknown> {
    const runId = event.instanceId;
    try {
      return await executeSalesReportWorkflow(
        this.env,
        runId,
        event.payload,
        step as unknown as WorkflowStepRunner
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Workflow failed unexpectedly.";
      const orgId = event.payload?.envelope?.orgId;
      if (orgId && runId) {
        try {
          const tier = await resolveOrgTierFromD1(this.env, orgId);
          await forTenant(this.env, { orgId, tier }, async (runSql) => {
            const failSql = `UPDATE public.reports
               SET status = CASE WHEN status IN ('published', 'refused', 'rejected') THEN status ELSE 'failed' END,
                   current_step = CASE WHEN status IN ('published', 'refused', 'rejected') THEN current_step ELSE 'failed' END,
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
