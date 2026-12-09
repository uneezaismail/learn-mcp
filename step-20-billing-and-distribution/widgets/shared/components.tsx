import type { ReactNode } from "react";
import type { McpUiHostContext } from "@modelcontextprotocol/ext-apps/react";

export function formatCurrency(amount: number, currency = "USD"): string {
  const safe = Number.isFinite(amount) ? amount : 0;
  const formatted = safe.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return currency === "PKR" ? `PKR ${formatted}` : `$${formatted}`;
}

export interface WidgetShellProps {
  title: string;
  subtitle?: string;
  actions?: ReactNode;
  connectError?: Error | null;
  toolError?: string | null;
  hostContext?: McpUiHostContext | null;
  children: ReactNode;
}

export function WidgetShell({
  title,
  subtitle,
  actions,
  connectError,
  toolError,
  hostContext,
  children,
}: WidgetShellProps) {
  const safeInsets = hostContext?.safeAreaInsets;
  const paddingStyle = safeInsets
    ? {
        paddingTop: safeInsets.top,
        paddingRight: safeInsets.right,
        paddingBottom: safeInsets.bottom,
        paddingLeft: safeInsets.left,
      }
    : undefined;

  if (connectError) {
    return (
      <div style={paddingStyle}>
        <NoticeBanner tone="error">Connection error: {connectError.message}</NoticeBanner>
      </div>
    );
  }

  return (
    <div style={paddingStyle}>
      <div className="sr-shell">
        <div className="sr-header">
          <div>
            <h2 className="sr-title">{title}</h2>
            {subtitle && <p className="sr-sub">{subtitle}</p>}
          </div>
          {actions}
        </div>
        {toolError && <NoticeBanner tone="error">{toolError}</NoticeBanner>}
        {children}
      </div>
    </div>
  );
}

export interface PillOption<T extends string> {
  value: T;
  label: string;
}

export interface PillTabsProps<T extends string> {
  ariaLabel: string;
  options: readonly PillOption<T>[];
  activeValue: T;
  disabled?: boolean;
  onSelect: (next: T) => void;
}

export function PillTabs<T extends string>({
  ariaLabel,
  options,
  activeValue,
  disabled,
  onSelect,
}: PillTabsProps<T>) {
  return (
    <div className="sr-pills" role="tablist" aria-label={ariaLabel}>
      {options.map((opt) => (
        <button
          key={opt.value}
          type="button"
          className={`sr-pill ${activeValue === opt.value ? "active" : ""}`}
          disabled={disabled}
          onClick={() => onSelect(opt.value)}
        >
          {opt.label}
        </button>
      ))}
    </div>
  );
}

export interface KpiTileItem {
  label: string;
  value: string | number;
  hint?: string;
}

export function KpiGrid({ items }: { items: readonly KpiTileItem[] }) {
  return (
    <div className="sr-kpis">
      {items.map((item) => (
        <div key={item.label} className="sr-kpi">
          <div className="sr-kpi-label">{item.label}</div>
          <div className="sr-kpi-val">{item.value}</div>
          {item.hint && (
            <div className="sr-sub" style={{ marginTop: 2 }}>
              {item.hint}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

export function StatusBadge({
  status,
  tone,
}: {
  status: string;
  tone?: "completed" | "pending" | "cancelled";
}) {
  const normalized = status.toLowerCase();
  const resolvedTone =
    tone ??
    (normalized === "completed" || normalized === "published" || normalized === "inserted"
      ? "completed"
      : normalized === "cancelled" ||
          normalized === "failed" ||
          normalized === "refused" ||
          normalized === "completed_with_errors"
        ? "cancelled"
        : "pending");
  return <span className={`sr-badge ${resolvedTone}`}>{status.replace(/_/g, " ")}</span>;
}

export function NoticeBanner({
  tone = "neutral",
  children,
}: {
  tone?: "neutral" | "error" | "success";
  children: ReactNode;
}) {
  const cls = tone === "error" ? "sr-notice error" : tone === "success" ? "sr-notice success" : "sr-notice";
  return <div className={cls}>{children}</div>;
}
