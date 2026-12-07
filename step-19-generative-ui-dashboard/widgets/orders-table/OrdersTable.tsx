import { useMemo, useState } from "react";
import {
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

interface OrderRow {
  order_id: string;
  order_date: string;
  status: "pending" | "completed" | "cancelled";
  customer_id: string;
  customer_name: string;
  city: string;
  item_count: number;
  order_total: number;
}

interface OrdersPayload {
  orgId: string;
  currency?: string;
  count: number;
  hasMore: boolean;
  nextCursor: string | null;
  truncated?: boolean;
  orders: OrderRow[];
}

interface OrderDetail {
  order_id: string;
  order_date: string;
  status: string;
  customer_name: string;
  city: string;
  order_total: number;
  items: Array<{
    line_no: number;
    product_id: string;
    product_name: string;
    quantity: number;
    unit_price: number;
    line_total: number;
  }>;
}

type SortKey = "order_date" | "customer_name" | "order_total";
type StatusFilter = "all" | "pending" | "completed" | "cancelled";

const STATUS_OPTIONS = [
  { value: "all", label: "All" },
  { value: "pending", label: "pending" },
  { value: "completed", label: "completed" },
  { value: "cancelled", label: "cancelled" },
] as const;

export function OrdersTable() {
  const { app, isConnected, connectError, data, setData, toolError, setToolError, hostContext } =
    useStockroomApp<OrdersPayload>("StockroomOrdersTable");

  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [search, setSearch] = useState("");
  const [sortKey, setSortKey] = useState<SortKey>("order_date");
  const [sortAsc, setSortAsc] = useState(false);
  const [loading, setLoading] = useState(false);
  const [selectedOrder, setSelectedOrder] = useState<OrderDetail | null>(null);
  const [loadingDetailId, setLoadingDetailId] = useState<string | null>(null);
  const currency = data?.currency ?? "USD";

  const filteredOrders = useMemo(() => {
    const list = data?.orders ?? [];
    const term = search.trim().toLowerCase();
    const matched = term
      ? list.filter(
          (o) =>
            o.order_id.toLowerCase().includes(term) ||
            o.customer_name.toLowerCase().includes(term) ||
            o.city.toLowerCase().includes(term)
        )
      : list;

    return [...matched].sort((a, b) => {
      const mult = sortAsc ? 1 : -1;
      if (sortKey === "order_total") return (a.order_total - b.order_total) * mult;
      return String(a[sortKey]).localeCompare(String(b[sortKey])) * mult;
    });
  }, [data?.orders, search, sortKey, sortAsc]);

  function toggleSort(key: SortKey) {
    if (sortKey === key) setSortAsc(!sortAsc);
    else {
      setSortKey(key);
      setSortAsc(key === "customer_name");
    }
  }

  async function fetchOrders(nextStatus: StatusFilter, cursor?: string) {
    if (!app) return;
    setLoading(true);
    setToolError(null);
    setSelectedOrder(null);
    try {
      const args: Record<string, unknown> = { limit: 20 };
      if (nextStatus !== "all") args.status = nextStatus;
      if (cursor) args.cursor = cursor;
      const res = (await app.callServerTool({
        name: "list_orders",
        arguments: args,
      })) as ToolResultLike;
      const err = extractToolError(res);
      if (err) {
        setToolError(err);
      } else {
        const parsed = parseToolPayload<OrdersPayload>(res);
        if (parsed) setData(parsed);
      }
    } catch (err) {
      setToolError(err instanceof Error ? err.message : "Failed to load orders.");
    } finally {
      setLoading(false);
    }
  }

  async function inspectOrder(orderId: string) {
    if (!app) return;
    if (selectedOrder?.order_id === orderId) {
      setSelectedOrder(null);
      return;
    }
    setLoadingDetailId(orderId);
    try {
      const res = (await app.callServerTool({
        name: "get_order",
        arguments: { orderId },
      })) as ToolResultLike;
      const err = extractToolError(res);
      if (err) {
        setToolError(err);
      } else {
        const detail = parseToolPayload<OrderDetail>(res);
        if (detail) setSelectedOrder(detail);
      }
    } catch (err) {
      setToolError(err instanceof Error ? err.message : "Failed to fetch order details.");
    } finally {
      setLoadingDetailId(null);
    }
  }

  async function exportCsv() {
    if (!app || filteredOrders.length === 0) return;
    const header = "order_id,order_date,status,customer_name,city,item_count,order_total";
    const rows = filteredOrders.map((o) =>
      [o.order_id, o.order_date, o.status, `"${o.customer_name.replace(/"/g, '""')}"`, o.city, o.item_count, o.order_total].join(",")
    );
    const csv = [header, ...rows].join("\n");
    const utf8Bytes = new TextEncoder().encode(csv);
    let binary = "";
    for (const byte of utf8Bytes) binary += String.fromCharCode(byte);
    const encoded = btoa(binary);
    await app.downloadFile({
      contents: [
        {
          type: "resource",
          resource: {
            uri: "file:///stockroom-orders.csv",
            mimeType: "text/csv",
            blob: encoded,
          },
        },
      ],
    });
  }

  return (
    <WidgetShell
      title="Company Orders"
      subtitle={data ? `${filteredOrders.length} order(s) shown` : isConnected ? "Waiting for tool data..." : "Connecting..."}
      connectError={connectError}
      toolError={toolError}
      hostContext={hostContext}
      actions={
        <div className="sr-row">
          <button type="button" className="sr-btn" onClick={() => void exportCsv()} disabled={filteredOrders.length === 0}>
            Export CSV
          </button>
          <button
            type="button"
            className="sr-btn primary"
            onClick={() => void fetchOrders(statusFilter)}
            disabled={loading || !isConnected}
          >
            {loading ? "Loading..." : "Refresh"}
          </button>
        </div>
      }
    >
      <div className="sr-header">
        <PillTabs
          ariaLabel="Order status filter"
          options={STATUS_OPTIONS}
          activeValue={statusFilter}
          disabled={loading}
          onSelect={(st) => {
            setStatusFilter(st);
            void fetchOrders(st);
          }}
        />
        <div style={{ minWidth: "180px", flex: "0 1 220px" }}>
          <input
            type="search"
            className="sr-input"
            placeholder="Filter ID, customer, city..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            aria-label="Filter orders"
          />
        </div>
      </div>

      {data?.truncated && (
        <NoticeBanner>
          Showing trimmed rows to fit chat payload limits. Use filters or Next Page to narrow results.
        </NoticeBanner>
      )}

      <div className="sr-table-wrap">
        <table className="sr-table">
          <thead>
            <tr>
              <th>Order</th>
              <th>
                <button type="button" onClick={() => toggleSort("order_date")}>
                  Date {sortKey === "order_date" ? (sortAsc ? "↑" : "↓") : ""}
                </button>
              </th>
              <th>
                <button type="button" onClick={() => toggleSort("customer_name")}>
                  Customer {sortKey === "customer_name" ? (sortAsc ? "↑" : "↓") : ""}
                </button>
              </th>
              <th>Status</th>
              <th>Items</th>
              <th>
                <button type="button" onClick={() => toggleSort("order_total")}>
                  Total {sortKey === "order_total" ? (sortAsc ? "↑" : "↓") : ""}
                </button>
              </th>
            </tr>
          </thead>
          <tbody>
            {filteredOrders.length === 0 ? (
              <tr>
                <td colSpan={6} style={{ textAlign: "center", color: "var(--sr-muted)" }}>
                  {data ? "No orders match this filter." : "No data loaded yet."}
                </td>
              </tr>
            ) : (
              filteredOrders.map((o) => (
                <tr key={o.order_id} onClick={() => void inspectOrder(o.order_id)}>
                  <td>
                    <strong>{o.order_id}</strong>
                    {loadingDetailId === o.order_id && <span className="sr-sub"> ...</span>}
                  </td>
                  <td>{o.order_date}</td>
                  <td>
                    <div>{o.customer_name}</div>
                    <div className="sr-sub">{o.city}</div>
                  </td>
                  <td>
                    <StatusBadge status={o.status} />
                  </td>
                  <td>{o.item_count}</td>
                  <td>{formatCurrency(Number(o.order_total), currency)}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      {selectedOrder && (
        <NoticeBanner>
          <div className="sr-header" style={{ marginBottom: "8px" }}>
            <strong>
              {selectedOrder.order_id} — {selectedOrder.customer_name} ({selectedOrder.city})
            </strong>
            <button
              type="button"
              className="sr-btn"
              onClick={() =>
                void app?.sendMessage({
                  role: "user",
                  content: [
                    {
                      type: "text",
                      text: `Summarize order ${selectedOrder.order_id} for ${selectedOrder.customer_name} (total $${selectedOrder.order_total.toFixed(2)}).`,
                    },
                  ],
                })
              }
            >
              Ask in Chat
            </button>
          </div>
          <table className="sr-table">
            <thead>
              <tr>
                <th>Product</th>
                <th>Qty</th>
                <th>Unit Price</th>
                <th>Line Total</th>
              </tr>
            </thead>
            <tbody>
              {selectedOrder.items.map((it) => (
                <tr key={it.line_no}>
                  <td>{it.product_name}</td>
                  <td>{it.quantity}</td>
                  <td>{formatCurrency(Number(it.unit_price), currency)}</td>
                  <td>{formatCurrency(Number(it.line_total), currency)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </NoticeBanner>
      )}

      {data?.hasMore && data.nextCursor && (
        <div className="sr-header">
          <span className="sr-sub">Click any row to inspect line items</span>
          <button
            type="button"
            className="sr-btn"
            onClick={() => void fetchOrders(statusFilter, data.nextCursor ?? undefined)}
            disabled={loading}
          >
            Next Page →
          </button>
        </div>
      )}
    </WidgetShell>
  );
}
