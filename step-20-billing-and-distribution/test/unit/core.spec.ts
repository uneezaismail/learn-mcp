import { describe, expect, it } from "vitest";
import { assertQueryIncludesOrgFilter, budgetOrdersPayload, computePeriodForecast, resolveKpiPeriodWindow } from "../../src/db";
import { chunkImportRows, parseOrderImportCsv } from "../../src/imports";
import {
  classifyErrorType,
  emitStructuredToolLog,
  formatStructuredToolLog,
  traceSpan,
} from "../../src/observability";
import { redactSecrets, sanitizeUntrustedText, validateMcpTokenClaims } from "../../src/security";
import { tenantKey, tenantObjectName } from "../../src/tenant";
import { computeSalesReportSummary, resolveReportDateRange } from "../../src/workflows";

describe("Step 20 Unit Tests: Core Helpers, Observability, and Boundaries", () => {
  it("computes deterministic report date ranges and sales summaries", () => {
    expect(resolveReportDateRange(2026, 12)).toEqual({
      startDate: "2026-01-01",
      endDate: "2026-12-31",
      spanMonths: 12,
    });
    expect(resolveReportDateRange(2026, 18)).toEqual({
      startDate: "2025-07-01",
      endDate: "2026-12-31",
      spanMonths: 18,
    });
    expect(resolveReportDateRange(2026, 999).spanMonths).toBe(120);

    const summary = computeSalesReportSummary(
      2026,
      [
        {
          orderId: "ORD-1",
          orderDate: "2026-11-05",
          customerId: "cust_kf",
          customerName: "Karachi Foods",
          productId: "prod_rice",
          productName: "Basmati Rice 5kg",
          quantity: 4,
          lineRevenue: 84,
        },
        {
          orderId: "ORD-2",
          orderDate: "2026-12-01",
          customerId: "cust_lm",
          customerName: "Lahore Mart",
          productId: "prod_oil",
          productName: "Cooking Oil 5L",
          quantity: 2,
          lineRevenue: 50,
        },
      ],
      "2026-01-01",
      "2026-12-31",
      12
    );

    expect(summary.totalOrders).toBe(2);
    expect(summary.totalUnits).toBe(6);
    expect(summary.totalRevenue).toBe(134);
    expect(summary.topProducts[0].productId).toBe("prod_rice");
    expect(summary.byMonth).toHaveLength(2);
  });

  it("parses CSV order imports cleanly and chunks into batches", () => {
    const csv = [
      "customer_id,order_date,product_id,quantity",
      "cust_kf,2026-12-01,prod_rice,3",
      "cust_lm,2026-12-02,prod_oil,5",
      "cust_it,2026-12-03,prod_rice,2",
    ].join("\n");
    const parsed = parseOrderImportCsv(csv);
    expect(parsed.rows).toHaveLength(3);
    expect(chunkImportRows(parsed.rows, 2)).toHaveLength(2);
    expect(() => parseOrderImportCsv("wrong_col,foo\n1,2")).toThrow("Invalid CSV header");
  });

  it("enforces tenant helper formatting and org_id query guards", () => {
    expect(tenantKey({ orgId: "org_unit" }, "settings")).toBe("org:org_unit:settings");
    expect(tenantObjectName({ orgId: "org_unit", userId: "usr_1" }, "user")).toBe("org:org_unit:user:usr_1");
    expect(() => assertQueryIncludesOrgFilter("SELECT * FROM public.orders", "badSql")).toThrow("Query check failed");
    assertQueryIncludesOrgFilter("SELECT * FROM public.orders WHERE org_id = $1", "goodSql");

    const bigOrders = Array.from({ length: 120 }, (_, i) => ({
      order_id: `ORD-${i}`,
      customer_name: "A".repeat(400),
      order_total: 100,
    }));
    const budgeted = budgetOrdersPayload("org_unit", bigOrders, false, null, 8_192);
    expect(budgeted.truncated).toBe(true);
    expect(budgeted.orders.length).toBeLessThan(120);
  });

  it("emits secret-free, PII-free structured JSON logs and executes custom trace spans", async () => {
    expect(classifyErrorType("Forbidden (403): token lacks required OAuth scope")).toBe("insufficient_scope");
    expect(classifyErrorType("Forbidden (403): Only company admins can remove members.")).toBe("forbidden_403");
    expect(classifyErrorType("Rate limit exceeded: maximum 20 write-tool calls")).toBe("rate_limit_exceeded");
    expect(classifyErrorType("Not found: order 'ORD-999'")).toBe("not_found");

    const captured: Array<{ level: string; line: string }> = [];
    const sink = {
      log: (line: string) => captured.push({ level: "log", line }),
      warn: (line: string) => captured.push({ level: "warn", line }),
      error: (line: string) => captured.push({ level: "error", line }),
    };

    const rec = emitStructuredToolLog(
      {
        toolName: "cancel_order",
        orgId: "org_u1",
        userId: "usr_u1",
        role: "admin",
        durationMs: 19.7,
        outcome: "denied",
        errorType: "Bearer supersecret-jwt-value confirmation_required",
        secretsToScrub: ["supersecret-jwt-value"],
      },
      sink
    );

    expect(rec.event).toBe("mcp.tool.call");
    expect(rec.durationMs).toBe(19);
    expect(captured).toHaveLength(1);
    expect(captured[0].level).toBe("warn");
    expect(captured[0].line).not.toContain("supersecret-jwt-value");
    expect(captured[0].line).not.toContain("@");

    const formatted = formatStructuredToolLog({
      toolName: "list_orders",
      orgId: "org_u1",
      userId: "usr_u1",
      role: "member",
      durationMs: 8,
      outcome: "allowed",
    });
    expect(formatted.outcome).toBe("allowed");
    expect(formatted.errorType).toBeUndefined();

    const spanVal = await traceSpan("unit.test.span", { "unit.key": "ok", "unit.count": 1 }, async () => "done");
    expect(spanVal).toBe("done");

    const tokenRes = validateMcpTokenClaims(
      { sub: "usr_1", iss: "https://a.example/api/auth", aud: "https://a.example/mcp", exp: Math.floor(Date.now() / 1000) + 120 },
      "tok",
      "https://a.example"
    );
    expect(tokenRes.ok).toBe(true);
    expect(sanitizeUntrustedText("ok\x00test")).toBe("ok test");
    expect(redactSecrets("Bearer my-token-xyz123", ["my-token-xyz123"])).not.toContain("my-token-xyz123");
  });

  it("resolves quarter/month/ytd KPI windows deterministically without invalid ranges", () => {
    const dec = new Date("2026-12-07T00:00:00.000Z");
    const lastQ = resolveKpiPeriodWindow("last_quarter", dec);
    expect(lastQ.periodLabel).toBe("Q3 2026");
    expect(lastQ.startDate).toBe("2026-07-01");
    expect(lastQ.endDate).toBe("2026-09-30");
    expect(lastQ.prevStartDate).toBe("2026-04-01");
    expect(lastQ.prevEndDate).toBe("2026-06-30");
    expect(lastQ.isClosedPeriod).toBe(true);

    const thisM = resolveKpiPeriodWindow("this_month", dec);
    expect(thisM.periodLabel).toBe("2026-12");
    expect(thisM.startDate).toBe("2026-12-01");
    expect(thisM.endDate).toBe("2026-12-31");
    expect(thisM.prevStartDate).toBe("2026-11-01");
    expect(thisM.prevEndDate).toBe("2026-11-30");
    expect(thisM.isClosedPeriod).toBe(false);

    const ytd = resolveKpiPeriodWindow("ytd", dec);
    expect(ytd.periodLabel).toBe("YTD 2026");
    expect(ytd.startDate).toBe("2026-01-01");
    expect(ytd.endDate).toBe("2026-12-07");

    // Historical trend-derived forecast (never hardcoded flat 5%)
    const q3GrowthForecast = computePeriodForecast({
      totalRevenue: 1165,
      previousRevenue: 502,
      periodLabel: "Q3 2026",
      elapsedDays: 92,
      totalDays: 92,
      isClosedPeriod: true,
    });
    expect(q3GrowthForecast.forecastRevenue).toBe(1456.25);
    expect(q3GrowthForecast.forecastBasis).toContain("Historical trend forecast");

    const noPriorForecast = computePeriodForecast({
      totalRevenue: 800,
      previousRevenue: 0,
      periodLabel: "Q3 2026",
      elapsedDays: 92,
      totalDays: 92,
      isClosedPeriod: true,
    });
    expect(noPriorForecast.forecastRevenue).toBe(800);
  });
});
