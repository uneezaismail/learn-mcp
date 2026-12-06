import { useMemo, useState } from "react";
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

export function OrdersTable() {
  const { app, isConnected, connectError, data, setData, toolError, setToolError, hostContext } =
    useStockroomApp<OrdersPayload>("StockroomOrdersTable");

  const [statusFilter, setStatusFilter] = useState<"all" | "pending" | "completed" | "cancelled">("all");
  const [search, setSearch] = useState("");
  const [sortKey, setSortKey] = useState<SortKey>("order_date");
  const [sortAsc, setSortAsc] = useState(false);
  const [loading, setLoading] = useState(false);
  const [selectedOrder, setSelectedOrder] = useState<OrderDetail | null>(null);
  const [loadingDetailId, setLoadingDetailId] = useState<string | null>(null);

  const safeInsets = hostContext?.safeAreaInsets;
  const paddingStyle = safeInsets
    ? {
        paddingTop: safeInsets.top,
        paddingRight: safeInsets.right,
        paddingBottom: safeInsets.bottom,
        paddingLeft: safeInsets.left,
      }
    : undefined;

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

  async function fetchOrders(nextStatus: typeof statusFilter, cursor?: string) {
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

  if (connectError) {
    return <div className="sr-notice error">Connection error: {connectError.message}</div>;
  }

  return (
    <div style={paddingStyle}>
      <div className="sr-shell">
        <div className="sr-header">
          <div>
            <h2 className="sr-title">Company Orders</h2>
            <p className="sr-sub">
              {data ? `${filteredOrders.length} order(s) shown` : isConnected ? "Waiting for tool data..." : "Connecting..."}
            </p>
          </div>
          <div className="sr-row">
            <button type="button" className="sr-btn" onClick={exportCsv} disabled={filteredOrders.length === 0}>
              Export CSV
            </button>
            <button
              type="button"
              className="sr-btn primary"
              onClick={() => fetchOrders(statusFilter)}
              disabled={loading || !isConnected}
            >
              {loading ? "Loading..." : "Refresh"}
            </button>
          </div>
        </div>

        <div className="sr-header">
          <div className="sr-pills" role="tablist" aria-label="Order status filter">
            {(["all", "pending", "completed", "cancelled"] as const).map((st) => (
              <button
                key={st}
                type="button"
                className={`sr-pill ${statusFilter === st ? "active" : ""}`}
                onClick={() => {
                  setStatusFilter(st);
                  void fetchOrders(st);
                }}
                disabled={loading}
              >
                {st === "all" ? "All" : st}
              </button>
            ))}
          </div>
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

        {toolError && <div className="sr-notice error">{toolError}</div>}
        {data?.truncated && (
          <div className="sr-notice">
            Showing trimmed rows to fit chat payload limits. Use filters or Next Page to narrow results.
          </div>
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
                      <span className={`sr-badge ${o.status}`}>{o.status}</span>
                    </td>
                    <td>{o.item_count}</td>
                    <td>${Number(o.order_total).toFixed(2)}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        {selectedOrder && (
          <div className="sr-notice">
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
                    <td>${Number(it.unit_price).toFixed(2)}</td>
                    <td>${Number(it.line_total).toFixed(2)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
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
      </div>
    </div>
  );
}
