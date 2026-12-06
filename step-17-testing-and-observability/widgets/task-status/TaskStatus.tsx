import { useEffect, useState } from "react";
import {
  extractToolError,
  parseToolPayload,
  useStockroomApp,
  type ToolResultLike,
} from "../shared/useStockroomApp";

interface SalesSummary {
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

interface TaskStatusPayload {
  runId?: string;
  taskId?: string;
  reportYear?: number;
  startDate?: string | null;
  endDate?: string | null;
  spanMonths?: number;
  status?: string;
  taskStatus?: string;
  currentStep?: string;
  progressPct?: number;
  stageLabel?: string;
  rowCount?: number;
  summary?: SalesSummary | null;
  inputRequests?: Array<{ params?: { message?: string } }> | null;
  requestState?: string | null;
  refusalReason?: string | null;
  cancelledReason?: string | null;
  errorReason?: string | null;
  task?: {
    taskId: string;
    status: string;
    statusMessage?: string;
    progress?: { percent?: number; stage?: string; label?: string };
  };
}

function normalizeDisplayStatus(p: TaskStatusPayload | null): "working" | "input_required" | "completed" | "cancelled" | "failed" {
  const raw = (p?.taskStatus ?? p?.task?.status ?? p?.status ?? "working").toLowerCase();
  if (raw === "published" || raw === "completed") return "completed";
  if (raw === "input_required") return "input_required";
  if (raw === "cancelled" || raw === "rejected") return "cancelled";
  if (raw === "refused" || raw === "failed" || raw === "timed_out") return "failed";
  return "working";
}

function formatMoney(n: number): string {
  return Number.isFinite(n) ? n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : "0.00";
}

export function TaskStatus() {
  const { app, connectError, data, setData, toolError, setToolError } =
    useStockroomApp<TaskStatusPayload>("Stockroom Task Status");
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [pendingCancelToken, setPendingCancelToken] = useState<string | null>(null);

  const taskId = data?.runId ?? data?.taskId ?? data?.task?.taskId ?? "";
  const displayStatus = normalizeDisplayStatus(data);
  const progressPct = Math.max(
    0,
    Math.min(100, Number(data?.progressPct ?? data?.task?.progress?.percent ?? (displayStatus === "completed" ? 100 : 10)))
  );
  const stageLabel =
    data?.stageLabel ??
    data?.task?.progress?.label ??
    data?.task?.statusMessage ??
    data?.currentStep ??
    "Working";

  const refreshStatus = async (targetRunId: string) => {
    if (!app || !targetRunId) return;
    const res = (await app.callServerTool({
      name: "get_report_status",
      arguments: { runId: targetRunId },
    })) as ToolResultLike;
    const err = extractToolError(res);
    if (err) {
      setToolError(err);
      return;
    }
    const parsed = parseToolPayload<TaskStatusPayload>(res);
    if (parsed) {
      setToolError(null);
      setData(parsed);
    }
  };

  useEffect(() => {
    if (!app || !taskId || displayStatus !== "working") return;
    const timer = window.setInterval(() => {
      void refreshStatus(taskId);
    }, 2500);
    return () => window.clearInterval(timer);
  }, [app, taskId, displayStatus]);

  const handleCancel = async () => {
    if (!app || !taskId) return;
    setBusyAction("cancel");
    try {
      const args: Record<string, unknown> = { runId: taskId };
      if (pendingCancelToken) {
        args.confirmTarget = taskId;
        args.confirmationToken = pendingCancelToken;
      }
      const res = (await app.callServerTool({
        name: "cancel_sales_report",
        arguments: args,
      })) as ToolResultLike;
      const err = extractToolError(res);
      if (err) {
        setToolError(err);
      } else {
        const parsed = parseToolPayload<TaskStatusPayload & { confirmationToken?: string }>(res);
        if (parsed?.status === "confirmation_required" && parsed.confirmationToken) {
          setPendingCancelToken(parsed.confirmationToken);
          setToolError(`Confirm irreversible cancellation of ${taskId} by clicking Cancel Task once more.`);
        } else if (parsed) {
          setPendingCancelToken(null);
          setToolError(null);
          setData(parsed);
        }
      }
    } finally {
      setBusyAction(null);
    }
  };

  const handleConfirmLargeReport = async (confirm: boolean) => {
    if (!app || !taskId) return;
    setBusyAction(confirm ? "confirm" : "decline");
    try {
      const res = (await app.callServerTool({
        name: "confirm_sales_report",
        arguments: {
          runId: taskId,
          confirm,
          ...(data?.requestState ? { requestState: data.requestState } : {}),
        },
      })) as ToolResultLike;
      const err = extractToolError(res);
      if (err) {
        setToolError(err);
      } else {
        const parsed = parseToolPayload<TaskStatusPayload>(res);
        if (parsed) setData(parsed);
      }
    } finally {
      setBusyAction(null);
    }
  };

  if (connectError) {
    return (
      <div className="sr-shell">
        <div className="sr-notice error">Failed to connect to host: {connectError.message}</div>
      </div>
    );
  }

  if (!data) {
    return (
      <div className="sr-shell">
        <div className="sr-header">
          <div>
            <h2 className="sr-title">Sales Report Task</h2>
            <p className="sr-sub">Waiting for task payload...</p>
          </div>
        </div>
      </div>
    );
  }

  const badgeClass =
    displayStatus === "completed"
      ? "sr-badge completed"
      : displayStatus === "input_required" || displayStatus === "working"
        ? "sr-badge pending"
        : "sr-badge cancelled";

  const promptMessage = data.inputRequests?.[0]?.params?.message;
  const issueMessage = data.cancelledReason ?? data.refusalReason ?? data.errorReason;

  return (
    <div className="sr-shell">
      <div className="sr-header">
        <div>
          <h2 className="sr-title">Sales Report Task</h2>
          <p className="sr-sub">
            Run <code>{taskId}</code>
            {data.spanMonths ? ` · ${data.spanMonths} month(s)` : ""}
            {data.startDate && data.endDate ? ` (${data.startDate} to ${data.endDate})` : ""}
          </p>
        </div>
        <span className={badgeClass}>{displayStatus}</span>
      </div>

      {toolError && <div className="sr-notice error">{toolError}</div>}

      <div>
        <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12, marginBottom: 6 }}>
          <span>{stageLabel}</span>
          <strong>{progressPct}%</strong>
        </div>
        <div
          style={{
            height: 8,
            borderRadius: 999,
            background: "rgba(128, 128, 128, 0.2)",
            overflow: "hidden",
          }}
        >
          <div
            style={{
              height: "100%",
              width: `${progressPct}%`,
              borderRadius: 999,
              background:
                displayStatus === "failed" || displayStatus === "cancelled"
                  ? "#dc2626"
                  : displayStatus === "completed"
                    ? "#16a34a"
                    : "var(--sr-accent)",
              transition: "width 250ms ease",
            }}
          />
        </div>
      </div>

      {displayStatus === "input_required" && (
        <div className="sr-notice">
          <p style={{ margin: "0 0 8px 0" }}>
            {promptMessage ?? "Confirmation is required before continuing this multi-year sales report."}
          </p>
          <div className="sr-row">
            <button
              type="button"
              className="sr-btn primary"
              disabled={busyAction !== null}
              onClick={() => void handleConfirmLargeReport(true)}
            >
              {busyAction === "confirm" ? "Confirming..." : "Confirm & Run"}
            </button>
            <button
              type="button"
              className="sr-btn danger"
              disabled={busyAction !== null}
              onClick={() => void handleConfirmLargeReport(false)}
            >
              Decline
            </button>
          </div>
        </div>
      )}

      {(displayStatus === "working" || displayStatus === "input_required") && (
        <div className="sr-row">
          <button
            type="button"
            className="sr-btn"
            disabled={busyAction !== null}
            onClick={() => void refreshStatus(taskId)}
          >
            Refresh
          </button>
          <button
            type="button"
            className="sr-btn danger"
            disabled={busyAction !== null}
            onClick={() => void handleCancel()}
          >
            {busyAction === "cancel" ? "Cancelling..." : "Cancel Task"}
          </button>
        </div>
      )}

      {issueMessage && (displayStatus === "failed" || displayStatus === "cancelled") && (
        <div className="sr-notice error">{issueMessage}</div>
      )}

      {data.summary && (
        <>
          <div className="sr-kpis">
            <div className="sr-kpi">
              <div className="sr-kpi-label">Orders</div>
              <div className="sr-kpi-val">{data.summary.totalOrders}</div>
            </div>
            <div className="sr-kpi">
              <div className="sr-kpi-label">Units Sold</div>
              <div className="sr-kpi-val">{data.summary.totalUnits}</div>
            </div>
            <div className="sr-kpi">
              <div className="sr-kpi-label">Total Revenue</div>
              <div className="sr-kpi-val">{formatMoney(data.summary.totalRevenue)}</div>
            </div>
          </div>

          {data.summary.topProducts.length > 0 && (
            <div className="sr-table-wrap">
              <h3 style={{ fontSize: 13, margin: "0 0 6px 0" }}>Top Products</h3>
              <table className="sr-table">
                <thead>
                  <tr>
                    <th>Product</th>
                    <th>Units</th>
                    <th>Revenue</th>
                  </tr>
                </thead>
                <tbody>
                  {data.summary.topProducts.map((p) => (
                    <tr key={p.productId}>
                      <td>{p.productName}</td>
                      <td>{p.units}</td>
                      <td>{formatMoney(p.revenue)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {data.summary.topCustomers.length > 0 && (
            <div className="sr-table-wrap">
              <h3 style={{ fontSize: 13, margin: "0 0 6px 0" }}>Top Customers</h3>
              <table className="sr-table">
                <thead>
                  <tr>
                    <th>Customer</th>
                    <th>Orders</th>
                    <th>Revenue</th>
                  </tr>
                </thead>
                <tbody>
                  {data.summary.topCustomers.map((c) => (
                    <tr key={c.customerId}>
                      <td>{c.customerName}</td>
                      <td>{c.orders}</td>
                      <td>{formatMoney(c.revenue)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </div>
  );
}
