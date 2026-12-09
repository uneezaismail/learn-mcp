import { resolveTenantContext, type AuthEnv } from "./auth";
import {
  INACTIVE_SUBSCRIPTION_STATUSES,
  assertQueryIncludesOrgFilter,
  forTenant,
  getCompanySubscription,
  type SqlRunner,
} from "./db";
import { traceSpan } from "./observability";
import type { TenantEnvelope, TenantTier } from "./tenant";

export const ORDER_IMPORTS_QUEUE_NAME = "learn-mcp-step-20-order-imports";
export const ORDER_IMPORTS_DLQ_NAME = "learn-mcp-step-20-order-imports-dlq";
export const IMPORT_BATCH_SIZE = 50;
export const MAX_IMPORT_CSV_CHARS = 100_000;
export const MAX_IMPORT_ROWS = 500;
export const ALLOWED_IMPORT_ROLES = new Set(["owner", "admin", "member"]);

export interface OrderImportRowPayload {
  rowNo: number;
  customerId: string;
  orderDate: string;
  productId: string;
  quantityRaw: string;
}

export interface OrderImportBatchMessage {
  kind: "order_import_batch";
  importId: string;
  envelope: TenantEnvelope;
  rows: OrderImportRowPayload[];
}

export interface ParsedCsvImport {
  rows: OrderImportRowPayload[];
}

export interface ImportFailureRow {
  rowNo: number;
  status: string;
  reason: string;
}

export interface ImportStatusSummary {
  orgId: string;
  importId: string;
  status: "queued" | "processing" | "completed" | "completed_with_errors" | "refused";
  finished: boolean;
  totalRows: number;
  doneRows: number;
  failedRows: number;
  pendingRows: number;
  refusalReason: string | null;
  createdAt: string;
  updatedAt: string;
  failureSummary: {
    shown: number;
    totalFailures: number;
    truncated: boolean;
    rows: ImportFailureRow[];
  };
}

/**
 * Splits a CSV string into RFC-4180 style records handling quoted commas and escaped double quotes.
 */
function parseCsvRecords(text: string): string[][] {
  const normalized = text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const records: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;

  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i];
    if (inQuotes) {
      if (ch === '"') {
        if (normalized[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n") {
      row.push(cell);
      if (row.some((c) => c.trim().length > 0)) {
        records.push(row);
      }
      row = [];
      cell = "";
    } else {
      cell += ch;
    }
  }

  if (inQuotes) {
    throw new Error("Invalid CSV: unclosed double quote.");
  }

  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    if (row.some((c) => c.trim().length > 0)) {
      records.push(row);
    }
  }

  return records;
}

/**
 * Validates CSV size, required header columns (`customer_id,order_date,product_id,quantity`),
 * and extracts 1-based data rows without executing per-row semantic checks (which run in the queue consumer).
 */
export function parseOrderImportCsv(csvText: string): ParsedCsvImport {
  if (csvText.length > MAX_IMPORT_CSV_CHARS) {
    throw new Error(
      `CSV exceeds the ${MAX_IMPORT_CSV_CHARS.toLocaleString("en-US")}-character inline limit. Split the upload into smaller CSV chunks (file uploads via R2 will lift this limit once supported).`
    );
  }

  const records = parseCsvRecords(csvText);
  if (records.length < 2) {
    throw new Error(
      "CSV must include a header row (`customer_id,order_date,product_id,quantity`) and at least one data row."
    );
  }

  const headers = records[0].map((h) => h.trim().toLowerCase());
  const requiredCols = ["customer_id", "order_date", "product_id", "quantity"] as const;
  const colIndex = new Map<string, number>();
  headers.forEach((h, idx) => {
    if (!colIndex.has(h)) colIndex.set(h, idx);
  });

  const missing = requiredCols.filter((c) => !colIndex.has(c));
  if (missing.length > 0) {
    throw new Error(
      `Invalid CSV header: missing required column(s) ${missing.join(", ")}. Expected columns: customer_id, order_date, product_id, quantity.`
    );
  }

  const dataRecords = records.slice(1);
  if (dataRecords.length > MAX_IMPORT_ROWS) {
    throw new Error(
      `CSV contains ${dataRecords.length} rows, exceeding the ${MAX_IMPORT_ROWS}-row limit per call.`
    );
  }

  const idxCustomer = colIndex.get("customer_id")!;
  const idxDate = colIndex.get("order_date")!;
  const idxProduct = colIndex.get("product_id")!;
  const idxQty = colIndex.get("quantity")!;

  const rows: OrderImportRowPayload[] = dataRecords.map((cols, i) => ({
    rowNo: i + 1,
    customerId: (cols[idxCustomer] ?? "").trim(),
    orderDate: (cols[idxDate] ?? "").trim(),
    productId: (cols[idxProduct] ?? "").trim(),
    quantityRaw: (cols[idxQty] ?? "").trim(),
  }));

  return { rows };
}

export function chunkImportRows(
  rows: OrderImportRowPayload[],
  batchSize = IMPORT_BATCH_SIZE
): OrderImportRowPayload[][] {
  const chunks: OrderImportRowPayload[][] = [];
  for (let i = 0; i < rows.length; i += batchSize) {
    chunks.push(rows.slice(i, i + batchSize));
  }
  return chunks;
}

function isValidIsoCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function validateImportRowFields(row: OrderImportRowPayload):
  | { ok: true; customerId: string; orderDate: string; productId: string; quantity: number }
  | { ok: false; reason: string } {
  if (!row.customerId || row.customerId.length > 100) {
    return { ok: false, reason: "Missing or invalid customer_id (1-100 chars required)." };
  }
  if (!isValidIsoCalendarDate(row.orderDate)) {
    return { ok: false, reason: `Invalid order_date '${row.orderDate}' (expected valid YYYY-MM-DD date).` };
  }
  if (!row.productId || row.productId.length > 100) {
    return { ok: false, reason: "Missing or invalid product_id (1-100 chars required)." };
  }
  if (!/^\d+$/.test(row.quantityRaw)) {
    return { ok: false, reason: `Invalid quantity '${row.quantityRaw}' (positive integer 1-10000 required).` };
  }
  const quantity = Number.parseInt(row.quantityRaw, 10);
  if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > 10_000) {
    return { ok: false, reason: `Quantity '${row.quantityRaw}' is out of range (must be 1-10000).` };
  }
  return {
    ok: true,
    customerId: row.customerId,
    orderDate: row.orderDate,
    productId: row.productId,
    quantity,
  };
}

export async function createImportJob(
  runSql: SqlRunner,
  orgId: string,
  userId: string,
  importId: string,
  totalRows: number
): Promise<void> {
  const sql = `INSERT INTO public.imports (org_id, import_id, started_by_user_id, status, total_rows)
     VALUES ($1, $2, $3, 'queued', $4)`;
  assertQueryIncludesOrgFilter(sql, "createImportJob");
  await runSql(sql, [orgId, importId, userId, totalRows]);
}

async function refreshImportSummary(
  runSql: SqlRunner,
  orgId: string,
  importId: string,
  forcedRefusalReason?: string
): Promise<void> {
  const importSql = `SELECT total_rows, status, refusal_reason
     FROM public.imports
     WHERE org_id = $1 AND import_id = $2
     LIMIT 1`;
  assertQueryIncludesOrgFilter(importSql, "refreshImportSummary.selectImport");
  const impRows = await runSql(importSql, [orgId, importId]);
  if (impRows.length === 0) return;

  const totalRows = Number(impRows[0].total_rows);
  const existingStatus = String(impRows[0].status);
  const existingRefusal = impRows[0].refusal_reason ? String(impRows[0].refusal_reason) : null;

  const countSql = `SELECT
       COUNT(*) FILTER (WHERE status = 'inserted')::int AS done_rows,
       COUNT(*) FILTER (WHERE status IN ('failed', 'refused'))::int AS failed_rows,
       COUNT(*) FILTER (WHERE status = 'refused')::int AS refused_rows
     FROM public.import_row_results
     WHERE org_id = $1 AND import_id = $2`;
  assertQueryIncludesOrgFilter(countSql, "refreshImportSummary.countRows");
  const counts = await runSql(countSql, [orgId, importId]);

  const doneRows = Number(counts[0]?.done_rows ?? 0);
  const failedRows = Number(counts[0]?.failed_rows ?? 0);
  const refusedRows = Number(counts[0]?.refused_rows ?? 0);
  const refusalReason = forcedRefusalReason ?? existingRefusal;

  let nextStatus: string = "processing";
  if (existingStatus === "refused" || refusedRows > 0 || refusalReason) {
    nextStatus = "refused";
  } else if (doneRows + failedRows >= totalRows) {
    nextStatus = failedRows > 0 ? "completed_with_errors" : "completed";
  }

  const updateSql = `UPDATE public.imports
     SET done_rows = $3,
         failed_rows = $4,
         status = $5,
         refusal_reason = COALESCE($6::text, refusal_reason),
         updated_at = NOW()
     WHERE org_id = $1 AND import_id = $2`;
  assertQueryIncludesOrgFilter(updateSql, "refreshImportSummary.update");
  await runSql(updateSql, [orgId, importId, doneRows, failedRows, nextStatus, refusalReason]);
}

export async function resolveOrgTierFromD1(
  env: Pick<AuthEnv, "DB">,
  orgId: string
): Promise<TenantTier> {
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

async function markBatchRefused(
  env: AuthEnv,
  orgId: string,
  importId: string,
  rows: OrderImportRowPayload[],
  reason: string,
  sqlRunnerOverride?: SqlRunner
): Promise<void> {
  const tier = await resolveOrgTierFromD1(env, orgId);
  await forTenant(
    env,
    { orgId, tier },
    async (runSql) => {
      const checkSql = `SELECT org_id FROM public.imports WHERE org_id = $1 AND import_id = $2 LIMIT 1`;
      assertQueryIncludesOrgFilter(checkSql, "markBatchRefused.check");
      const impRows = await runSql(checkSql, [orgId, importId]);
      if (impRows.length === 0) return;

      for (const row of rows) {
        const insertRowSql = `INSERT INTO public.import_row_results (org_id, import_id, row_no, status, order_id, error_reason)
           VALUES ($1, $2, $3, 'refused', NULL, $4)
           ON CONFLICT (org_id, import_id, row_no) DO NOTHING`;
        assertQueryIncludesOrgFilter(insertRowSql, "markBatchRefused.insertRow");
        await runSql(insertRowSql, [orgId, importId, row.rowNo, reason]);
      }

      await refreshImportSummary(runSql, orgId, importId, reason);
    },
    sqlRunnerOverride
  );
}

/**
 * Consumes one `order_import_batch` message:
 * 1) Re-verifies in D1 at runtime that the caller still belongs to `envelope.orgId` with an import-capable role.
 * 2) Verifies the `imports` record belongs to `(envelope.orgId, envelope.userId)`.
 * 3) Validates each row and writes valid orders idempotently via `(org_id, import_row_key)` + `import_row_results`.
 *
 * Returns `"ack"` for processed, refused, or permanently invalid data; throws on transient DB failures so callers retry.
 */
export async function processOrderImportBatchMessage(
  env: AuthEnv,
  message: OrderImportBatchMessage,
  sqlRunnerOverride?: SqlRunner
): Promise<"processed" | "refused"> {
  const { importId, envelope, rows } = message;
  if (!envelope?.orgId || !envelope?.userId || !importId || !Array.isArray(rows)) {
    return "refused";
  }

  // Runtime authority re-check in D1: never trust roles captured when the import was queued.
  const tenantAuth = await resolveTenantContext(env, envelope.userId, envelope.orgId);
  if ("error" in tenantAuth) {
    const reason = `Refused at runtime: ${tenantAuth.error}`;
    await markBatchRefused(env, envelope.orgId, importId, rows, reason, sqlRunnerOverride);
    return "refused";
  }
  if (!ALLOWED_IMPORT_ROLES.has(tenantAuth.role)) {
    const reason = `Refused at runtime: role '${tenantAuth.role}' is not permitted to import orders.`;
    await markBatchRefused(env, envelope.orgId, importId, rows, reason, sqlRunnerOverride);
    return "refused";
  }

  let outcome: "processed" | "refused" = "processed";

  await forTenant(
    env,
    { orgId: tenantAuth.orgId, tier: tenantAuth.tier },
    async (runSql) => {
      const impCheckSql = `SELECT org_id, started_by_user_id, status, refusal_reason
         FROM public.imports
         WHERE org_id = $1 AND import_id = $2
         LIMIT 1`;
      assertQueryIncludesOrgFilter(impCheckSql, "processBatch.checkImport");
      const impRows = await runSql(impCheckSql, [tenantAuth.orgId, importId]);
      if (impRows.length === 0) {
        outcome = "refused";
        return;
      }

      const imp = impRows[0];
      if (String(imp.started_by_user_id) !== envelope.userId) {
        const reason = "Refused: import envelope user mismatch.";
        for (const row of rows) {
          const insertRefusedSql = `INSERT INTO public.import_row_results (org_id, import_id, row_no, status, order_id, error_reason)
             VALUES ($1, $2, $3, 'refused', NULL, $4)
             ON CONFLICT (org_id, import_id, row_no) DO NOTHING`;
          assertQueryIncludesOrgFilter(insertRefusedSql, "processBatch.insertUserMismatch");
          await runSql(insertRefusedSql, [tenantAuth.orgId, importId, row.rowNo, reason]);
        }
        await refreshImportSummary(runSql, tenantAuth.orgId, importId, reason);
        outcome = "refused";
        return;
      }

      if (String(imp.status) === "refused") {
        const reason = imp.refusal_reason
          ? String(imp.refusal_reason)
          : "Import was previously refused.";
        for (const row of rows) {
          const insertRefusedSql = `INSERT INTO public.import_row_results (org_id, import_id, row_no, status, order_id, error_reason)
             VALUES ($1, $2, $3, 'refused', NULL, $4)
             ON CONFLICT (org_id, import_id, row_no) DO NOTHING`;
          assertQueryIncludesOrgFilter(insertRefusedSql, "processBatch.insertPrevRefused");
          await runSql(insertRefusedSql, [tenantAuth.orgId, importId, row.rowNo, reason]);
        }
        await refreshImportSummary(runSql, tenantAuth.orgId, importId, reason);
        outcome = "refused";
        return;
      }

      const sub = await getCompanySubscription(runSql, tenantAuth.orgId);
      if (INACTIVE_SUBSCRIPTION_STATUSES.has(sub.status)) {
        const reason =
          `Refused at runtime: company subscription status is '${sub.status}' — upgrade or reactivate your plan to resume queued bulk imports.`;
        for (const row of rows) {
          const insertRefusedSql = `INSERT INTO public.import_row_results (org_id, import_id, row_no, status, order_id, error_reason)
             VALUES ($1, $2, $3, 'refused', NULL, $4)
             ON CONFLICT (org_id, import_id, row_no) DO NOTHING`;
          assertQueryIncludesOrgFilter(insertRefusedSql, "processBatch.insertPlanCanceled");
          await runSql(insertRefusedSql, [tenantAuth.orgId, importId, row.rowNo, reason]);
        }
        await refreshImportSummary(runSql, tenantAuth.orgId, importId, reason);
        outcome = "refused";
        return;
      }

      for (const row of rows) {
        const seenSql = `SELECT status FROM public.import_row_results WHERE org_id = $1 AND import_id = $2 AND row_no = $3 LIMIT 1`;
        assertQueryIncludesOrgFilter(seenSql, "processBatch.seenRow");
        const seen = await runSql(seenSql, [tenantAuth.orgId, importId, row.rowNo]);
        if (seen.length > 0) {
          continue; // Already handled by an earlier delivery (idempotent at-least-once consumer).
        }

        const validated = validateImportRowFields(row);
        if (!validated.ok) {
          const failSql = `INSERT INTO public.import_row_results (org_id, import_id, row_no, status, order_id, error_reason)
             VALUES ($1, $2, $3, 'failed', NULL, $4)
             ON CONFLICT (org_id, import_id, row_no) DO NOTHING`;
          assertQueryIncludesOrgFilter(failSql, "processBatch.recordInvalidRow");
          await runSql(failSql, [tenantAuth.orgId, importId, row.rowNo, validated.reason]);
          continue;
        }

        const custSql = `SELECT customer_id FROM public.customers WHERE org_id = $1 AND customer_id = $2 LIMIT 1`;
        assertQueryIncludesOrgFilter(custSql, "processBatch.checkCustomer");
        const custRows = await runSql(custSql, [tenantAuth.orgId, validated.customerId]);
        if (custRows.length === 0) {
          const failCustSql = `INSERT INTO public.import_row_results (org_id, import_id, row_no, status, order_id, error_reason)
             VALUES ($1, $2, $3, 'failed', NULL, $4)
             ON CONFLICT (org_id, import_id, row_no) DO NOTHING`;
          assertQueryIncludesOrgFilter(failCustSql, "processBatch.recordMissingCustomer");
          await runSql(failCustSql, [
            tenantAuth.orgId,
            importId,
            row.rowNo,
            `Customer '${validated.customerId}' does not exist in this company.`,
          ]);
          continue;
        }

        const prodSql = `SELECT product_id, catalog_price::float AS catalog_price
           FROM public.products
           WHERE org_id = $1 AND product_id = $2
           LIMIT 1`;
        assertQueryIncludesOrgFilter(prodSql, "processBatch.checkProduct");
        const prodRows = await runSql(prodSql, [tenantAuth.orgId, validated.productId]);
        if (prodRows.length === 0) {
          const failProdSql = `INSERT INTO public.import_row_results (org_id, import_id, row_no, status, order_id, error_reason)
             VALUES ($1, $2, $3, 'failed', NULL, $4)
             ON CONFLICT (org_id, import_id, row_no) DO NOTHING`;
          assertQueryIncludesOrgFilter(failProdSql, "processBatch.recordMissingProduct");
          await runSql(failProdSql, [
            tenantAuth.orgId,
            importId,
            row.rowNo,
            `Product '${validated.productId}' does not exist in this company.`,
          ]);
          continue;
        }

        const unitPrice = Number(prodRows[0].catalog_price);
        const importRowKey = `${importId}:${row.rowNo}`;

        const existingOrdSql = `SELECT order_id FROM public.orders WHERE org_id = $1 AND import_row_key = $2 LIMIT 1`;
        assertQueryIncludesOrgFilter(existingOrdSql, "processBatch.checkExistingOrder");
        const existingOrders = await runSql(existingOrdSql, [tenantAuth.orgId, importRowKey]);

        let orderId: string;
        if (existingOrders.length > 0) {
          orderId = String(existingOrders[0].order_id);
        } else {
          orderId = `ORD-${importId.slice(-6).toUpperCase()}-R${row.rowNo}`;
          const insOrderSql = `INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status, import_row_key)
             VALUES ($1, $2, $3, $4::date, 'completed', $5)
             ON CONFLICT (org_id, order_id) DO NOTHING`;
          assertQueryIncludesOrgFilter(insOrderSql, "processBatch.insertOrder");
          await runSql(insOrderSql, [
            tenantAuth.orgId,
            orderId,
            validated.customerId,
            validated.orderDate,
            importRowKey,
          ]);
        }

        const insItemSql = `INSERT INTO public.order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
           VALUES ($1, $2, 1, $3, $4, $5)
           ON CONFLICT (org_id, order_id, line_no) DO NOTHING`;
        assertQueryIncludesOrgFilter(insItemSql, "processBatch.insertOrderItem");
        await runSql(insItemSql, [
          tenantAuth.orgId,
          orderId,
          validated.productId,
          validated.quantity,
          unitPrice,
        ]);

        const okRowSql = `INSERT INTO public.import_row_results (org_id, import_id, row_no, status, order_id, error_reason)
           VALUES ($1, $2, $3, 'inserted', $4, NULL)
           ON CONFLICT (org_id, import_id, row_no) DO NOTHING`;
        assertQueryIncludesOrgFilter(okRowSql, "processBatch.recordInsertedRow");
        await runSql(okRowSql, [tenantAuth.orgId, importId, row.rowNo, orderId]);
      }

      await refreshImportSummary(runSql, tenantAuth.orgId, importId);
    },
    sqlRunnerOverride
  );

  return outcome;
}

/**
 * Dead-letter queue handler for messages that exhausted `max_retries`.
 * Marks remaining unprocessed rows in that batch as `failed` so the import reaches a finished state
 * with clear diagnostics instead of hanging indefinitely.
 */
export async function processOrderImportDlqMessage(
  env: AuthEnv,
  message: OrderImportBatchMessage,
  sqlRunnerOverride?: SqlRunner
): Promise<void> {
  const { importId, envelope, rows } = message;
  if (!envelope?.orgId || !importId || !Array.isArray(rows)) return;

  const tier = await resolveOrgTierFromD1(env, envelope.orgId);
  const dlqReason = "Moved to dead-letter queue after exhausting delivery retries.";

  await forTenant(
    env,
    { orgId: envelope.orgId, tier },
    async (runSql) => {
      const impSql = `SELECT org_id FROM public.imports WHERE org_id = $1 AND import_id = $2 LIMIT 1`;
      assertQueryIncludesOrgFilter(impSql, "processDlq.checkImport");
      const impRows = await runSql(impSql, [envelope.orgId, importId]);
      if (impRows.length === 0) return;

      for (const row of rows) {
        const failSql = `INSERT INTO public.import_row_results (org_id, import_id, row_no, status, order_id, error_reason)
           VALUES ($1, $2, $3, 'failed', NULL, $4)
           ON CONFLICT (org_id, import_id, row_no) DO NOTHING`;
        assertQueryIncludesOrgFilter(failSql, "processDlq.markRowFailed");
        await runSql(failSql, [envelope.orgId, importId, row.rowNo, dlqReason]);
      }

      await refreshImportSummary(runSql, envelope.orgId, importId);
    },
    sqlRunnerOverride
  );
}

export async function handleOrderImportBatch(
  batch: MessageBatch<OrderImportBatchMessage>,
  env: AuthEnv,
  sqlRunnerOverride?: SqlRunner
): Promise<void> {
  for (const msg of batch.messages) {
    try {
      await traceSpan(
        "queue.order_import_batch",
        {
          "tenant.org_id": msg.body?.envelope?.orgId ?? "unknown",
          "import.id": msg.body?.importId ?? "unknown",
          "import.rows": Array.isArray(msg.body?.rows) ? msg.body.rows.length : 0,
        },
        () => processOrderImportBatchMessage(env, msg.body, sqlRunnerOverride)
      );
      msg.ack();
    } catch {
      // Transient infrastructure/database error: ask Cloudflare Queues to retry with backoff.
      msg.retry();
    }
  }
}

export async function handleOrderImportDlqBatch(
  batch: MessageBatch<OrderImportBatchMessage>,
  env: AuthEnv,
  sqlRunnerOverride?: SqlRunner
): Promise<void> {
  for (const msg of batch.messages) {
    try {
      await processOrderImportDlqMessage(env, msg.body, sqlRunnerOverride);
      msg.ack();
    } catch {
      msg.retry();
    }
  }
}

/**
 * Fetches status and summarized failures strictly for the signed-in user's own import within their company.
 */
export async function getImportStatusForUser(
  runSql: SqlRunner,
  orgId: string,
  userId: string,
  importId: string
): Promise<ImportStatusSummary | null> {
  const impSql = `SELECT import_id, status, total_rows, done_rows, failed_rows, refusal_reason, created_at, updated_at
     FROM public.imports
     WHERE org_id = $1 AND import_id = $2 AND started_by_user_id = $3
     LIMIT 1`;
  assertQueryIncludesOrgFilter(impSql, "getImportStatusForUser.import");
  const impRows = await runSql(impSql, [orgId, importId, userId]);
  if (impRows.length === 0) return null;

  const r = impRows[0];
  const totalRows = Number(r.total_rows);
  const doneRows = Number(r.done_rows);
  const failedRows = Number(r.failed_rows);
  const status = String(r.status) as ImportStatusSummary["status"];
  const finished =
    status === "completed" || status === "completed_with_errors" || status === "refused";
  const pendingRows = finished ? 0 : Math.max(0, totalRows - doneRows - failedRows);

  const failSql = `SELECT row_no, status, error_reason
     FROM public.import_row_results
     WHERE org_id = $1 AND import_id = $2 AND status IN ('failed', 'refused')
     ORDER BY row_no ASC
     LIMIT 20`;
  assertQueryIncludesOrgFilter(failSql, "getImportStatusForUser.failures");
  const failRows = await runSql(failSql, [orgId, importId]);

  const mappedFailures: ImportFailureRow[] = failRows.map((fr) => ({
    rowNo: Number(fr.row_no),
    status: String(fr.status),
    reason: fr.error_reason ? String(fr.error_reason) : "Unknown import error",
  }));

  return {
    orgId,
    importId: String(r.import_id),
    status,
    finished,
    totalRows,
    doneRows,
    failedRows,
    pendingRows,
    refusalReason: r.refusal_reason ? String(r.refusal_reason) : null,
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
    failureSummary: {
      shown: mappedFailures.length,
      totalFailures: failedRows,
      truncated: failedRows > mappedFailures.length,
      rows: mappedFailures,
    },
  };
}

export interface RecentImportItem {
  importId: string;
  status: ImportStatusSummary["status"];
  totalRows: number;
  doneRows: number;
  failedRows: number;
  pendingRows: number;
  createdAt: string;
  updatedAt: string;
}

/**
 * Lists recent queued/completed bulk CSV import batches strictly for the signed-in user and company.
 */
export async function listRecentImportsForUser(
  runSql: SqlRunner,
  orgId: string,
  userId: string,
  statusFilter: "all" | "pending" | "completed" | "completed_with_errors" | "refused" = "all",
  limit = 10
): Promise<RecentImportItem[]> {
  const safeLimit = Math.max(1, Math.min(25, Math.floor(limit)));
  const params: unknown[] = [orgId, userId];
  let statusClause = "";
  if (statusFilter === "pending") {
    statusClause = "AND status IN ('queued', 'processing')";
  } else if (statusFilter !== "all") {
    params.push(statusFilter);
    statusClause = `AND status = $${params.length}`;
  }
  params.push(safeLimit);

  const sql = `SELECT import_id, status, total_rows, done_rows, failed_rows, created_at, updated_at
     FROM public.imports
     WHERE org_id = $1 AND started_by_user_id = $2 ${statusClause}
     ORDER BY created_at DESC
     LIMIT $${params.length}`;
  assertQueryIncludesOrgFilter(sql, "listRecentImportsForUser");

  const rows = await runSql(sql, params);
  return rows.map((r) => {
    const totalRows = Number(r.total_rows ?? 0);
    const doneRows = Number(r.done_rows ?? 0);
    const failedRows = Number(r.failed_rows ?? 0);
    const status = String(r.status) as ImportStatusSummary["status"];
    const finished =
      status === "completed" || status === "completed_with_errors" || status === "refused";
    return {
      importId: String(r.import_id),
      status,
      totalRows,
      doneRows,
      failedRows,
      pendingRows: finished ? 0 : Math.max(0, totalRows - doneRows - failedRows),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  });
}
