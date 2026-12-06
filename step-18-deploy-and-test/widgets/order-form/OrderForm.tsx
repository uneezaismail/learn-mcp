import { useMemo, useState, type FormEvent } from "react";
import {
  extractToolError,
  parseToolPayload,
  useStockroomApp,
  type ToolResultLike,
} from "../shared/useStockroomApp";

interface CustomerOption {
  customerId: string;
  name: string;
  city: string;
}

interface ProductOption {
  productId: string;
  name: string;
  catalogPrice: number;
}

interface OrderFormPayload {
  orgId: string;
  currency?: string;
  customers: CustomerOption[];
  products: ProductOption[];
}

interface CreatedOrderResult {
  orderId: string;
  orderDate: string;
  status: string;
  customerName: string;
  itemCount: number;
  orderTotal: number;
  items: Array<{
    lineNo: number;
    productId: string;
    productName: string;
    quantity: number;
    unitPrice: number;
  }>;
}

interface LineDraft {
  productId: string;
  quantity: number;
}

export function OrderForm() {
  const { app, isConnected, connectError, data, toolError, setToolError, hostContext } =
    useStockroomApp<OrderFormPayload>("StockroomOrderForm");

  const [customerId, setCustomerId] = useState("");
  const [orderDate, setOrderDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [lines, setLines] = useState<LineDraft[]>([{ productId: "", quantity: 1 }]);
  const [submitting, setSubmitting] = useState(false);
  const [createdOrder, setCreatedOrder] = useState<CreatedOrderResult | null>(null);

  const safeInsets = hostContext?.safeAreaInsets;
  const paddingStyle = safeInsets
    ? {
        paddingTop: safeInsets.top,
        paddingRight: safeInsets.right,
        paddingBottom: safeInsets.bottom,
        paddingLeft: safeInsets.left,
      }
    : undefined;

  const customers = data?.customers ?? [];
  const products = data?.products ?? [];
  const currency = data?.currency ?? "USD";

  const effectiveCustomerId = customerId || customers[0]?.customerId || "";
  const effectiveLines = lines.map((l) => ({
    productId: l.productId || products[0]?.productId || "",
    quantity: l.quantity,
  }));

  const priceMap = useMemo(() => {
    const map = new Map<string, ProductOption>();
    for (const p of products) map.set(p.productId, p);
    return map;
  }, [products]);

  const estimatedTotal = useMemo(
    () =>
      effectiveLines.reduce((sum, line) => {
        const prod = priceMap.get(line.productId);
        return sum + (prod ? prod.catalogPrice * Math.max(0, line.quantity) : 0);
      }, 0),
    [effectiveLines, priceMap]
  );

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!app || !effectiveCustomerId) return;
    const validItems = effectiveLines.filter((l) => l.productId && l.quantity >= 1);
    if (validItems.length === 0) {
      setToolError("Add at least one valid product and quantity.");
      return;
    }

    setSubmitting(true);
    setToolError(null);
    setCreatedOrder(null);
    try {
      const res = (await app.callServerTool({
        name: "create_order",
        arguments: {
          customerId: effectiveCustomerId,
          orderDate: orderDate || undefined,
          items: validItems,
        },
      })) as ToolResultLike;

      const err = extractToolError(res);
      if (err) {
        setToolError(err);
      } else {
        const created = parseToolPayload<CreatedOrderResult>(res);
        if (created) setCreatedOrder(created);
      }
    } catch (err) {
      setToolError(err instanceof Error ? err.message : "Failed to create order.");
    } finally {
      setSubmitting(false);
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
            <h2 className="sr-title">New Sales Order</h2>
            <p className="sr-sub">
              {data ? `Company currency: ${currency}` : isConnected ? "Loading company catalog..." : "Connecting..."}
            </p>
          </div>
        </div>

        {toolError && <div className="sr-notice error">{toolError}</div>}

        {createdOrder && (
          <div className="sr-notice success">
            <div className="sr-header">
              <strong>
                Created {createdOrder.orderId} for {createdOrder.customerName} — Total {currency} {createdOrder.orderTotal.toFixed(2)}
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
                        text: `Order ${createdOrder.orderId} has been placed for ${createdOrder.customerName} (${createdOrder.itemCount} line items, total ${currency} ${createdOrder.orderTotal.toFixed(2)}).`,
                      },
                    ],
                  })
                }
              >
                Send Receipt to Chat
              </button>
            </div>
          </div>
        )}

        <form onSubmit={(e) => void handleSubmit(e)} style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
          <div className="sr-row">
            <div style={{ flex: "2 1 220px" }}>
              <label className="sr-sub" htmlFor="cust-select">Customer</label>
              <select
                id="cust-select"
                className="sr-select"
                value={effectiveCustomerId}
                onChange={(e) => setCustomerId(e.target.value)}
                disabled={customers.length === 0 || submitting}
              >
                {customers.length === 0 ? (
                  <option value="">No customers loaded</option>
                ) : (
                  customers.map((c) => (
                    <option key={c.customerId} value={c.customerId}>
                      {c.name} ({c.city})
                    </option>
                  ))
                )}
              </select>
            </div>
            <div style={{ flex: "1 1 140px" }}>
              <label className="sr-sub" htmlFor="order-date">Order Date</label>
              <input
                id="order-date"
                type="date"
                className="sr-input"
                value={orderDate}
                onChange={(e) => setOrderDate(e.target.value)}
                disabled={submitting}
              />
            </div>
          </div>

          <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
            <div className="sr-header">
              <span className="sr-sub">Line Items</span>
              <button
                type="button"
                className="sr-btn"
                onClick={() => setLines([...lines, { productId: products[0]?.productId ?? "", quantity: 1 }])}
                disabled={submitting || products.length === 0}
              >
                + Add Line
              </button>
            </div>

            {effectiveLines.map((line, idx) => {
              const prod = priceMap.get(line.productId);
              const lineSub = prod ? prod.catalogPrice * line.quantity : 0;
              return (
                <div key={idx} className="sr-row">
                  <div style={{ flex: "3 1 200px" }}>
                    <select
                      className="sr-select"
                      aria-label={`Product line ${idx + 1}`}
                      value={line.productId}
                      onChange={(e) => {
                        const next = [...lines];
                        next[idx] = { ...next[idx], productId: e.target.value };
                        setLines(next);
                      }}
                      disabled={submitting || products.length === 0}
                    >
                      {products.map((p) => (
                        <option key={p.productId} value={p.productId}>
                          {p.name} ({currency} {p.catalogPrice.toFixed(2)})
                        </option>
                      ))}
                    </select>
                  </div>
                  <div style={{ flex: "0 0 84px" }}>
                    <input
                      type="number"
                      min={1}
                      max={10000}
                      className="sr-input"
                      aria-label={`Quantity line ${idx + 1}`}
                      value={line.quantity}
                      onChange={(e) => {
                        const next = [...lines];
                        next[idx] = { ...next[idx], quantity: Math.max(1, Number(e.target.value) || 1) };
                        setLines(next);
                      }}
                      disabled={submitting}
                    />
                  </div>
                  <div style={{ minWidth: "70px", textAlign: "right", fontWeight: 600 }}>
                    {currency} {lineSub.toFixed(2)}
                  </div>
                  {lines.length > 1 && (
                    <button
                      type="button"
                      className="sr-btn danger"
                      onClick={() => setLines(lines.filter((_, i) => i !== idx))}
                      disabled={submitting}
                    >
                      Remove
                    </button>
                  )}
                </div>
              );
            })}
          </div>

          <div className="sr-header" style={{ paddingTop: "6px", borderTop: "1px solid var(--sr-border)" }}>
            <strong>Estimated Total: {currency} {estimatedTotal.toFixed(2)}</strong>
            <button
              type="submit"
              className="sr-btn primary"
              disabled={submitting || !isConnected || !effectiveCustomerId || products.length === 0}
            >
              {submitting ? "Placing Order..." : "Create Order"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
