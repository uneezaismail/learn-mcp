import { useMemo, useState } from "react";
import {
  KpiGrid,
  NoticeBanner,
  PillTabs,
  WidgetShell,
  formatCurrency,
} from "../shared/components";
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
  currency?: string;
  groupBy: "month" | "product" | "customer";
  rowCount: number;
  rows: SummaryRow[];
}

const GROUP_OPTIONS = [
  { value: "month", label: "By Month" },
  { value: "product", label: "By Product" },
  { value: "customer", label: "By Customer" },
] as const;

export function SalesChart() {
  const { app, isConnected, connectError, data, setData, toolError, setToolError, hostContext } =
    useStockroomApp<SalesSummaryPayload>("StockroomSalesChart");
  const [loading, setLoading] = useState(false);

  const activeGroup = data?.groupBy ?? "month";
  const currency = data?.currency ?? "USD";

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

  return (
    <WidgetShell
      title="Sales Analytics"
      subtitle={data ? `Grouped by ${activeGroup}` : isConnected ? "Waiting for summary..." : "Connecting..."}
      connectError={connectError}
      toolError={toolError}
      hostContext={hostContext}
      actions={
        <PillTabs
          ariaLabel="Sales summary dimension"
          options={GROUP_OPTIONS}
          activeValue={activeGroup}
          disabled={loading || !isConnected}
          onSelect={(g) => void switchGroup(g)}
        />
      }
    >
      <KpiGrid
        items={[
          { label: "Total Revenue", value: formatCurrency(totalRevenue, currency) },
          { label: "Buckets Shown", value: chartBars.length },
          {
            label: `Top ${activeGroup}`,
            value: chartBars.length > 0 ? [...chartBars].sort((a, b) => b.value - a.value)[0].label : "—",
          },
        ]}
      />

      {chartBars.length === 0 ? (
        <NoticeBanner>No sales data available for this selection.</NoticeBanner>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
          <svg
            role="img"
            aria-label={`Sales revenue bar chart by ${activeGroup}`}
            viewBox={`0 0 640 ${Math.max(120, chartBars.length * 34)}`}
            style={{ width: "100%", height: "auto", overflow: "visible" }}
          >
            {chartBars.map((bar, idx) => {
              const y = idx * 34 + 6;
              const barWidth = Math.max(4, Math.round((bar.value / maxVal) * 320));
              return (
                <g key={`${idx}-${bar.label}`}>
                  <text x={0} y={y + 15} fontSize="12" fill="currentColor">
                    {bar.label.length > 22 ? `${bar.label.slice(0, 21)}…` : bar.label}
                  </text>
                  <rect x={175} y={y + 2} width={barWidth} height={20} rx={4} fill="var(--sr-accent)" />
                  <text x={182 + barWidth} y={y + 16} fontSize="12" fontWeight="600" fill="currentColor">
                    {formatCurrency(bar.value, currency)}
                  </text>
                </g>
              );
            })}
          </svg>
        </div>
      )}
    </WidgetShell>
  );
}
