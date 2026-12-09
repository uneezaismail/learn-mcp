import { useState } from "react";
import { KpiGrid, NoticeBanner, StatusBadge, WidgetShell } from "../shared/components";
import { extractToolError, parseToolPayload, useStockroomApp, type ToolResultLike } from "../shared/useStockroomApp";

interface UsageMeter {
  used: number;
  limit: number;
}

interface PlanStatusPayload {
  kind?: "plan_status";
  orgId?: string;
  planId: "free" | "pro" | "team";
  displayName: string;
  priceMonthlyUsd?: number;
  status: string;
  month: string;
  resetsAt: string;
  allowMultiYearReports?: boolean;
  allowUpgradeLinks?: boolean;
  canUpgrade?: boolean;
  recommendedUpgradePlan?: "pro" | "team" | null;
  upgradeUrl?: string | null;
  usage: {
    toolCalls: UsageMeter;
    reports: UsageMeter;
    imports: UsageMeter;
  };
}

function MeterBar({ label, used, limit }: { label: string; used: number; limit: number }) {
  const safeLimit = Math.max(1, limit);
  const pct = Math.min(100, Math.round((used / safeLimit) * 100));
  const atLimit = used >= limit;

  return (
    <div style={{ marginBottom: 10 }}>
      <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12, marginBottom: 4 }}>
        <span>{label}</span>
        <strong>
          {used} / {limit} ({pct}%)
        </strong>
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
            width: `${pct}%`,
            borderRadius: 999,
            background: atLimit ? "#dc2626" : pct >= 80 ? "#d97706" : "var(--sr-accent)",
            transition: "width 250ms ease",
          }}
        />
      </div>
    </div>
  );
}

export function PlanStatus() {
  const { app, connectError, data, setData, toolError, setToolError, hostContext } =
    useStockroomApp<PlanStatusPayload>("Stockroom Plan & Usage");
  const [refreshing, setRefreshing] = useState(false);

  const refreshPlan = async () => {
    if (!app) return;
    setRefreshing(true);
    try {
      const res = (await app.callServerTool({
        name: "get_my_plan",
        arguments: {},
      })) as ToolResultLike;
      const err = extractToolError(res);
      if (err) {
        setToolError(err);
      } else {
        const parsed = parseToolPayload<PlanStatusPayload>(res);
        if (parsed) {
          setToolError(null);
          setData(parsed);
        }
      }
    } finally {
      setRefreshing(false);
    }
  };

  const openCheckoutOutsideChat = async () => {
    if (!app || !data?.upgradeUrl) return;
    await app.openLink({ url: data.upgradeUrl });
  };

  if (!data) {
    return (
      <WidgetShell
        title="Plan & Monthly Usage"
        subtitle="Waiting for plan status..."
        connectError={connectError}
        toolError={toolError}
        hostContext={hostContext}
      >
        <p className="sr-sub">Loading your company subscription and monthly usage counters.</p>
      </WidgetShell>
    );
  }

  const priceText = data.priceMonthlyUsd && data.priceMonthlyUsd > 0 ? `$${data.priceMonthlyUsd}/mo` : "Free ($0/mo)";
  const showUpgradeButton =
    Boolean(data.allowUpgradeLinks !== false) &&
    Boolean(data.canUpgrade) &&
    Boolean(data.upgradeUrl);

  return (
    <WidgetShell
      title={`Plan: ${data.displayName}`}
      subtitle={`Billing cycle ${data.month} · ${priceText} · Resets ${data.resetsAt.slice(0, 10)} UTC`}
      connectError={connectError}
      toolError={toolError}
      hostContext={hostContext}
      actions={
        <div className="sr-row">
          <StatusBadge status={data.status} />
          <button
            type="button"
            className="sr-btn"
            disabled={refreshing || !app}
            onClick={() => void refreshPlan()}
          >
            {refreshing ? "Refreshing..." : "Refresh"}
          </button>
          {showUpgradeButton && (
            <button
              type="button"
              className="sr-btn primary"
              onClick={() => void openCheckoutOutsideChat()}
            >
              Upgrade Outside Chat
            </button>
          )}
        </div>
      }
    >
      <KpiGrid
        items={[
          { label: "Tool Calls", value: `${data.usage.toolCalls.used} / ${data.usage.toolCalls.limit}` },
          { label: "Sales Reports", value: `${data.usage.reports.used} / ${data.usage.reports.limit}` },
          { label: "Bulk Imports", value: `${data.usage.imports.used} / ${data.usage.imports.limit}` },
        ]}
      />

      <MeterBar
        label="Monthly Tool Calls"
        used={data.usage.toolCalls.used}
        limit={data.usage.toolCalls.limit}
      />
      <MeterBar
        label="Monthly Sales Reports"
        used={data.usage.reports.used}
        limit={data.usage.reports.limit}
      />
      <MeterBar
        label="Monthly Bulk Imports"
        used={data.usage.imports.used}
        limit={data.usage.imports.limit}
      />

      {data.status === "canceled" && (
        <NoticeBanner tone="error">
          This company subscription is canceled. Queued background jobs and metered tools stay paused until reactivated.
        </NoticeBanner>
      )}
    </WidgetShell>
  );
}
