import { useState } from "react";
import {
  KpiGrid,
  NoticeBanner,
  PillTabs,
  StatusBadge,
  WidgetShell,
  formatCurrency,
} from "../shared/components";
import {
  extractToolError,
  parseToolPayload,
  useStockroomApp,
  type ToolResultLike,
} from "../shared/useStockroomApp";

type KpiPeriod = "this_month" | "last_quarter" | "this_quarter" | "ytd";

interface SalesKpisPayload {
  kind?: "sales_kpis";
  orgId: string;
  currency?: string;
  period: KpiPeriod;
  periodLabel: string;
  startDate: string;
  endDate: string;
  totalOrders: number;
  completedOrders: number;
  pendingOrders: number;
  totalUnits: number;
  totalRevenue: number;
  averageOrderValue: number;
  previousRevenue: number | null;
  revenueChangePct: number | null;
  forecastRevenue: number;
  forecastBasis: string;
  salesThreshold: number;
  thresholdPct: number | null;
  topProduct?: { name: string; revenue: number } | null;
  topCustomer?: { name: string; revenue: number } | null;
}

interface DashboardOverviewPayload {
  kind: "dashboard_overview";
  orgId: string;
  currency?: string;
  salesThreshold: number;
  neonSales: {
    ytdRevenue: number;
    completedOrders: number;
    pendingOrders: number;
    lastQuarterRevenue: number;
  };
  draftOrder: {
    itemCount: number;
    estimatedTotal: number;
  };
  queueImports: {
    pendingCount: number;
    totalCount: number;
    latestImportId: string | null;
    latestStatus: string | null;
  };
  workflowReports: {
    activeCount: number;
    awaitingApprovalCount: number;
    latestRunId: string | null;
    latestStatus: string | null;
  };
}

type KpiCardPayload = SalesKpisPayload | DashboardOverviewPayload;

const PERIOD_OPTIONS = [
  { value: "last_quarter", label: "Last Quarter" },
  { value: "this_quarter", label: "This Quarter" },
  { value: "this_month", label: "This Month" },
  { value: "ytd", label: "Year to Date" },
] as const;

export function KpiCard() {
  const { app, isConnected, connectError, data, setData, toolError, setToolError, hostContext } =
    useStockroomApp<KpiCardPayload>("StockroomKpiCard");
  const [loading, setLoading] = useState(false);

  async function switchPeriod(period: KpiPeriod) {
    if (!app) return;
    setLoading(true);
    setToolError(null);
    try {
      const res = (await app.callServerTool({
        name: "get_sales_kpis",
        arguments: { period },
      })) as ToolResultLike;
      const err = extractToolError(res);
      if (err) {
        setToolError(err);
      } else {
        const parsed = parseToolPayload<KpiCardPayload>(res);
        if (parsed) setData(parsed);
      }
    } catch (err) {
      setToolError(err instanceof Error ? err.message : "Could not refresh KPIs.");
    } finally {
      setLoading(false);
    }
  }

  if (data && data.kind === "dashboard_overview") {
    const cur = data.currency ?? "USD";
    return (
      <WidgetShell
        title="Executive Operations Overview"
        subtitle={`Live multi-store snapshot for ${data.orgId}`}
        connectError={connectError}
        toolError={toolError}
        hostContext={hostContext}
        actions={
          <button
            type="button"
            className="sr-btn"
            disabled={!app || loading}
            onClick={() => void switchPeriod("last_quarter")}
          >
            Sales KPIs
          </button>
        }
      >
        <KpiGrid
          items={[
            {
              label: "Neon YTD Revenue",
              value: formatCurrency(data.neonSales.ytdRevenue, cur),
              hint: `${data.neonSales.completedOrders} completed, ${data.neonSales.pendingOrders} pending`,
            },
            {
              label: "User Draft (Durable Object)",
              value: `${data.draftOrder.itemCount} item(s)`,
              hint: `Est. ${formatCurrency(data.draftOrder.estimatedTotal, cur)}`,
            },
            {
              label: "Bulk Imports (Queues)",
              value: `${data.queueImports.pendingCount} pending`,
              hint: data.queueImports.latestImportId
                ? `${data.queueImports.latestImportId} (${data.queueImports.latestStatus})`
                : "No imports yet",
            },
            {
              label: "Reports (Workflows)",
              value: `${data.workflowReports.activeCount} active`,
              hint: `${data.workflowReports.awaitingApprovalCount} awaiting approval`,
            },
          ]}
        />
        <div className="sr-row">
          <span className="sr-sub">
            Alert Threshold: {formatCurrency(data.salesThreshold, cur)}
          </span>
          {data.queueImports.latestStatus && (
            <StatusBadge status={`import: ${data.queueImports.latestStatus}`} />
          )}
          {data.workflowReports.latestStatus && (
            <StatusBadge status={`report: ${data.workflowReports.latestStatus}`} />
          )}
        </div>
      </WidgetShell>
    );
  }

  const kpi = data as SalesKpisPayload | null;
  const activePeriod: KpiPeriod = kpi?.period ?? "last_quarter";
  const cur = kpi?.currency ?? "USD";

  const changeHint =
    kpi && kpi.revenueChangePct !== null
      ? `${kpi.revenueChangePct >= 0 ? "+" : ""}${kpi.revenueChangePct.toFixed(1)}% vs prior period`
      : kpi && kpi.previousRevenue !== null
        ? `Prior: ${formatCurrency(kpi.previousRevenue, cur)}`
        : undefined;

  return (
    <WidgetShell
      title="Sales KPIs & Forecast"
      subtitle={
        kpi
          ? `${kpi.periodLabel} (${kpi.startDate} to ${kpi.endDate})`
          : isConnected
            ? "Waiting for KPI snapshot..."
            : "Connecting..."
      }
      connectError={connectError}
      toolError={toolError}
      hostContext={hostContext}
      actions={
        <PillTabs
          ariaLabel="KPI period"
          options={PERIOD_OPTIONS}
          activeValue={activePeriod}
          disabled={loading || !isConnected}
          onSelect={(p) => void switchPeriod(p)}
        />
      }
    >
      {!kpi ? (
        <NoticeBanner>Ask for a quarter, month, or forecast to load live sales KPIs.</NoticeBanner>
      ) : (
        <>
          <KpiGrid
            items={[
              {
                label: "Period Revenue",
                value: formatCurrency(kpi.totalRevenue, cur),
                hint: changeHint,
              },
              {
                label: "Orders / Units",
                value: `${kpi.totalOrders} / ${kpi.totalUnits}`,
                hint: `${kpi.completedOrders} completed, ${kpi.pendingOrders} pending`,
              },
              {
                label: "Avg Order Value",
                value: formatCurrency(kpi.averageOrderValue, cur),
                hint: kpi.topCustomer ? `Top: ${kpi.topCustomer.name}` : undefined,
              },
              {
                label: "Forecast / Run-Rate",
                value: formatCurrency(kpi.forecastRevenue, cur),
                hint:
                  kpi.thresholdPct !== null
                    ? `${kpi.thresholdPct.toFixed(0)}% of ${formatCurrency(kpi.salesThreshold, cur)} target`
                    : kpi.forecastBasis,
              },
            ]}
          />

          {kpi.totalOrders === 0 && (
            <NoticeBanner>
              No orders recorded in {kpi.periodLabel}. Try Last Quarter or Year to Date for historical activity.
            </NoticeBanner>
          )}

          <div className="sr-header">
            <span className="sr-sub">
              {kpi.topProduct
                ? `Top product: ${kpi.topProduct.name} (${formatCurrency(kpi.topProduct.revenue, cur)})`
                : kpi.forecastBasis}
            </span>
            <button
              type="button"
              className="sr-btn"
              disabled={!app}
              onClick={() =>
                void app?.sendMessage({
                  role: "user",
                  content: [
                    {
                      type: "text",
                      text: `Show the monthly sales breakdown chart and pending orders for ${kpi.periodLabel}.`,
                    },
                  ],
                })
              }
            >
              Drill Into Chart & Orders
            </button>
          </div>
        </>
      )}
    </WidgetShell>
  );
}
