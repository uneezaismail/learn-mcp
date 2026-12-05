import { useMemo, useState } from "react";
import {
  extractToolError,
  parseToolPayload,
  useStockroomApp,
  type ToolResultLike,
} from "../shared/useStockroomApp";

interface SummaryRow {
  month?: string;
  product_name?: string;
  customer_name?: string;
  city?: string;
  category_name?: string;
  order_count?: number;
  units_sold?: number;
  revenue?: number;
  total_spend?: number;
}

interface SalesSummaryPayload {
  orgId: string;
  groupBy: "month" | "product" | "customer";
  rowCount: number;
  rows: SummaryRow[];
}

export function SalesChart() {
  const { app, isConnected, connectError, data, setData, toolError, setToolError, hostContext } =
    useStockroomApp<SalesSummaryPayload>("StockroomSalesChart");
  const [loading, setLoading] = useState(false);

  const safeInsets = hostContext?.safeAreaInsets;
  const paddingStyle = safeInsets
    ? {
        paddingTop: safeInsets.top,
        paddingRight: safeInsets.right,
        paddingBottom: safeInsets.bottom,
        paddingLeft: safeInsets.left,
      }
    : undefined;

  const activeGroup = data?.groupBy ?? "month";

  const chartBars = useMemo(() => {
    const rows = data?.rows ?? [];
    return rows.slice(0, 12).map((r) => {
      const label = r.month ?? r.product_name ?? r.customer_name ?? "Item";
      const value = Number(r.revenue ?? r.total_spend ?? 0);
      const sub = r.city ?? r.category_name ?? (r.units_sold !== undefined ? `${r.units_sold} units` : "");
      return { label, value, sub, orders: r.order_count };
    });
  }, [data?.rows]);

  const totalRevenue = useMemo(
    () => chartBars.reduce((acc, b) => acc + b.value, 0),
    [chartBars]
  );

  const maxVal = useMemo(
    () => Math.max(1, ...chartBars.map((b) => b.value)),
    [chartBars]
  );

  async function switchGroup(groupBy: "month" | "product" | "customer") {
    if (!app) return;
    setLoading(true);
    setToolError(null);
    try {
      const res = (await app.callServerTool({
        name: "get_sales_summary",
        arguments: { groupBy },
      })) as ToolResultLike;
      const err = extractToolError(res);
      if (err) {
        setToolError(err);
      } else {
        const parsed = parseToolPayload<SalesSummaryPayload>(res);
        if (parsed) setData(parsed);
      }
    } catch (err) {
      setToolError(err instanceof Error ? err.message : "Failed to switch grouping.");
    } finally {
      setLoading(false);
    }
  }

  if (connectError) {
    return <div className="sr-notice error">Connection error: {connectError.message}</div>;
  }

  return (
    <div style={paddingStyle}>
      <div className="sr-shell">
        <div className="sr-header">
          <div>
            <h2 className="sr-title">Sales Analytics</h2>
            <p className="sr-sub">
              {data ? `Grouped by ${activeGroup}` : isConnected ? "Waiting for summary..." : "Connecting..."}
            </p>
          </div>
          <div className="sr-pills" role="tablist" aria-label="Sales summary dimension">
            {(["month", "product", "customer"] as const).map((g) => (
              <button
                key={g}
                type="button"
                className={`sr-pill ${activeGroup === g ? "active" : ""}`}
                disabled={loading || !isConnected}
                onClick={() => void switchGroup(g)}
              >
                {g === "month" ? "By Month" : g === "product" ? "By Product" : "By Customer"}
              </button>
            ))}
          </div>
        </div>

        <div className="sr-kpis">
          <div className="sr-kpi">
            <div className="sr-kpi-label">Total Revenue</div>
            <div className="sr-kpi-val">${totalRevenue.toFixed(2)}</div>
          </div>
          <div className="sr-kpi">
            <div className="sr-kpi-label">Buckets Shown</div>
            <div className="sr-kpi-val">{chartBars.length}</div>
          </div>
          <div className="sr-kpi">
            <div className="sr-kpi-label">Top {activeGroup}</div>
            <div className="sr-kpi-val" style={{ fontSize: "0.95rem" }}>
              {chartBars.length > 0
                ? [...chartBars].sort((a, b) => b.value - a.value)[0].label
                : "—"}
            </div>
          </div>
        </div>

        {toolError && <div className="sr-notice error">{toolError}</div>}

        {chartBars.length === 0 ? (
          <div className="sr-notice">No sales data available for this selection.</div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
            <svg
              role="img"
              aria-label={`Sales revenue bar chart by ${activeGroup}`}
              viewBox={`0 0 600 ${Math.max(120, chartBars.length * 34)}`}
              style={{ width: "100%", height: "auto", overflow: "visible" }}
            >
              {chartBars.map((bar, idx) => {
                const y = idx * 34 + 6;
                const barWidth = Math.max(4, Math.round((bar.value / maxVal) * 320));
                return (
                  <g key={`${idx}-${bar.label}`}>
                    <text
                      x={0}
                      y={y + 15}
                      fontSize="12"
                      fill="currentColor"
                    >
                      {bar.label.length > 22 ? `${bar.label.slice(0, 21)}…` : bar.label}
                    </text>
                    <rect
                      x={175}
                      y={y + 2}
                      width={barWidth}
                      height={20}
                      rx={4}
                      fill="var(--sr-accent)"
                    />
                    <text
                      x={182 + barWidth}
                      y={y + 16}
                      fontSize="12"
                      fontWeight="600"
                      fill="currentColor"
                    >
                      ${bar.value.toFixed(2)}
                    </text>
                  </g>
                );
              })}
            </svg>
          </div>
        )}
      </div>
    </div>
  );
}
