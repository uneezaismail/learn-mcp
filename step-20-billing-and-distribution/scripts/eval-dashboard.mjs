import fs from "node:fs";
import path from "node:path";

const stepDir = path.resolve(import.meta.dirname, "..");

const MCP_PROTOCOL_VERSION = "2026-07-28";
const MODERN_META = {
  "io.modelcontextprotocol/protocolVersion": MCP_PROTOCOL_VERSION,
  "io.modelcontextprotocol/clientInfo": {
    name: "stockroom-dashboard-eval",
    version: "1.0.0",
  },
  "io.modelcontextprotocol/clientCapabilities": {},
};

const WIDGET_EXPECTED_TITLES = {
  "ui://stockroom/kpi-card.html": "Stockroom Sales KPI Card",
  "ui://stockroom/orders-table.html": "Stockroom Orders Table",
  "ui://stockroom/sales-chart.html": "Stockroom Sales Chart",
  "ui://stockroom/order-form.html": "Stockroom Order Entry",
  "ui://stockroom/task-status.html": "Stockroom Task Status",
  "ui://stockroom/plan-status.html": "Stockroom Plan &amp; Monthly Usage",
};

function encodeMcpName(value) {
  if (/^[A-Za-z0-9_.-]+$/.test(value)) return value;
  return `=?base64?${Buffer.from(value, "utf8").toString("base64")}?=`;
}

function loadDotDevVars() {
  const varsPath = path.join(stepDir, ".dev.vars");
  const out = {};
  if (!fs.existsSync(varsPath)) return out;
  for (const line of fs.readFileSync(varsPath, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq > 0) out[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
  }
  return out;
}

function extractToolDefsFromSource() {
  const src = fs.readFileSync(path.join(stepDir, "src", "index.ts"), "utf8");
  const uriMap = {
    KPI_CARD_URI: "ui://stockroom/kpi-card.html",
    ORDERS_TABLE_URI: "ui://stockroom/orders-table.html",
    SALES_CHART_URI: "ui://stockroom/sales-chart.html",
    ORDER_FORM_URI: "ui://stockroom/order-form.html",
    TASK_STATUS_URI: "ui://stockroom/task-status.html",
    PLAN_STATUS_URI: "ui://stockroom/plan-status.html",
  };
  const tools = new Map();
  const regex =
    /(?:registerAppTool\(\s*server,\s*|server\.registerTool\(\s*)"([a-z0-9_]+)"\s*,\s*\{([\s\S]*?)\n\s*\},\s*\r?\n\s*async/g;
  let match;
  while ((match = regex.exec(src)) !== null) {
    const name = match[1];
    const block = match[2];
    const uriMatch = block.match(/resourceUri:\s*([A-Z0-9_]+)/);
    const descMatch = block.match(/description:\s*(?:\r?\n\s*)?"([^"]+)"/);
    tools.set(name, {
      name,
      description: descMatch ? descMatch[1] : `Stockroom tool ${name}`,
      widgetUri: uriMatch ? uriMap[uriMatch[1]] ?? null : null,
      input_schema: { type: "object", additionalProperties: true },
    });
  }
  return tools;
}

const fileVars = loadDotDevVars();
const anthropicKey = process.env.ANTHROPIC_API_KEY || fileVars.ANTHROPIC_API_KEY || "";
const serverUrl =
  process.env.EVAL_MCP_URL ||
  fileVars.EVAL_MCP_URL ||
  "https://learn-mcp-step-20.uneezaismailmcp.workers.dev/mcp";
const mcpToken = process.env.EVAL_MCP_TOKEN || fileVars.EVAL_MCP_TOKEN || "";
const dryRun = process.argv.includes("--dry-run");
const liveMcpOnly = process.argv.includes("--live-mcp");
const prompts = JSON.parse(
  fs.readFileSync(path.join(stepDir, "evals", "dashboard-prompts.json"), "utf8")
);

const DEFAULT_READ_ONLY_CASES = [
  {
    name: "get_sales_kpis",
    arguments: { period: "last_quarter" },
    assertResult: (sc) => sc?.kind === "sales_kpis" && Number.isFinite(sc.totalRevenue) && Number.isFinite(sc.forecastRevenue),
  },
  {
    name: "get_sales_summary",
    arguments: { groupBy: "customer" },
    assertResult: (sc) => sc?.groupBy === "customer" && Array.isArray(sc.rows),
  },
  {
    name: "get_dashboard_overview",
    arguments: {},
    assertResult: (sc) =>
      sc?.kind === "dashboard_overview" &&
      Boolean(sc.neonSales && sc.draftOrder && sc.queueImports && sc.workflowReports),
  },
  {
    name: "list_orders",
    arguments: { limit: 5 },
    assertResult: (sc) => Array.isArray(sc?.orders),
  },
  {
    name: "open_order_form",
    arguments: {},
    assertResult: (sc) => Array.isArray(sc?.customers) && Array.isArray(sc?.products),
  },
  {
    name: "list_recent_imports",
    arguments: { status: "all", limit: 5 },
    assertResult: (sc) => sc?.kind === "recent_imports" && Array.isArray(sc.imports),
  },
  {
    name: "view_draft",
    arguments: {},
    assertResult: (sc) => sc !== null && typeof sc === "object" && "draft" in sc,
  },
  {
    name: "search_sales_policy",
    arguments: { query: "office pizza catering budget" },
    assertResult: (sc) => sc?.abstained === true,
  },
  {
    name: "find_products",
    arguments: { query: "cold chain box" },
    assertResult: (sc) => Array.isArray(sc?.products),
  },
  {
    name: "describe_schema",
    arguments: {},
    assertResult: (sc) => Array.isArray(sc?.tables),
  },
  {
    name: "answer_business_question",
    arguments: { question: "monthly_revenue" },
    assertResult: (sc) => Array.isArray(sc?.rows),
  },
  {
    name: "compare_designs",
    arguments: { comparison: "revenue_totals" },
    assertResult: (sc) => Boolean(sc?.comparison),
  },
  {
    name: "get_company_settings",
    arguments: {},
    assertResult: (sc) => typeof sc?.currency === "string" && Number.isFinite(sc?.salesThreshold),
  },
  {
    name: "list_my_companies",
    arguments: {},
    assertResult: (sc) => Array.isArray(sc?.companies) && sc.companies.length >= 1,
  },
  {
    name: "list_company_members",
    arguments: {},
    assertResult: (sc) => Array.isArray(sc?.members),
  },
  {
    name: "get_audit_log",
    arguments: { limit: 5 },
    assertResult: (sc) => Array.isArray(sc?.entries),
  },
  {
    name: "list_recent_events",
    arguments: { limit: 5 },
    assertResult: (sc) => Array.isArray(sc?.events),
  },
];

async function mcpRpcCall(method, params = {}) {
  const targetName =
    method === "tools/call" && typeof params?.name === "string"
      ? params.name
      : method === "resources/read" && typeof params?.uri === "string"
        ? params.uri
        : null;

  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "Mcp-Protocol-Version": MCP_PROTOCOL_VERSION,
    "Mcp-Method": method,
    Authorization: `Bearer ${mcpToken}`,
  };
  if (targetName) {
    headers["Mcp-Name"] = encodeMcpName(targetName);
  }

  const res = await fetch(serverUrl, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: Date.now(),
      method,
      params: { ...params, _meta: MODERN_META },
    }),
  });
  if (!res.ok) {
    throw new Error(`MCP ${method} HTTP ${res.status}: ${await res.text()}`);
  }
  const text = await res.text();
  const sseData = text.split(/\r?\n/).find((l) => l.startsWith("data:"))?.slice(5).trim();
  const parsed = JSON.parse(sseData || text);
  if (parsed.error) {
    throw new Error(`MCP ${method} RPC error: ${JSON.stringify(parsed.error)}`);
  }
  return parsed.result;
}

async function fetchLiveMcpToolDefs() {
  const result = await mcpRpcCall("tools/list", {});
  const tools = new Map();
  for (const t of result?.tools ?? []) {
    tools.set(t.name, {
      name: t.name,
      description: t.description || "",
      input_schema: t.inputSchema || { type: "object" },
      widgetUri: t._meta?.ui?.resourceUri ?? null,
    });
  }
  return tools;
}

async function runDryCheck() {
  const tools = extractToolDefsFromSource();
  if (prompts.length !== 20) {
    throw new Error(`Expected exactly 20 dashboard eval prompts, found ${prompts.length}`);
  }
  const widgetModule = fs.readFileSync(path.join(stepDir, "src", "generated", "widgets.ts"), "utf8");
  const expectedKeys = ["kpiCard", "ordersTable", "salesChart", "orderForm", "taskStatus"];
  for (const key of expectedKeys) {
    if (!widgetModule.includes(`${key}:`)) {
      throw new Error(`Missing built widget key '${key}' in src/generated/widgets.ts`);
    }
  }

  let widgetMappings = 0;
  for (const p of prompts) {
    for (const toolName of p.expectedTools) {
      const toolDef = tools.get(toolName);
      if (!toolDef) {
        throw new Error(`Prompt ${p.id} expects missing MCP tool '${toolName}'`);
      }
      if (p.expectedWidgets.length > 0 && toolDef.widgetUri) {
        widgetMappings += 1;
      }
    }
    for (const wUri of p.expectedWidgets) {
      const matched = p.expectedTools.some((t) => tools.get(t)?.widgetUri === wUri);
      if (!matched) {
        throw new Error(
          `Prompt ${p.id} expects widget '${wUri}' not bound to any expected tool [${p.expectedTools.join(", ")}]`
        );
      }
    }
  }

  console.log(
    JSON.stringify({
      ok: true,
      mode: "dry-run",
      promptsValidated: prompts.length,
      registeredTools: tools.size,
      widgetBindingsVerified: widgetMappings,
      protocolVersion: MCP_PROTOCOL_VERSION,
      readOnlyE2eCasesConfigured: DEFAULT_READ_ONLY_CASES.length,
    })
  );
}

async function verifyLiveMcpEndToEnd() {
  if (!mcpToken) {
    throw new Error("EVAL_MCP_TOKEN is required for --live-mcp end-to-end execution.");
  }
  const liveTools = await fetchLiveMcpToolDefs();
  let callsPassed = 0;
  const checkedWidgets = new Set();

  for (const tc of DEFAULT_READ_ONLY_CASES) {
    const def = liveTools.get(tc.name);
    if (!def) throw new Error(`Live MCP server missing expected tool '${tc.name}'`);
    const callRes = await mcpRpcCall("tools/call", { name: tc.name, arguments: tc.arguments });
    if (callRes?.isError) {
      throw new Error(`Live MCP tool '${tc.name}' returned error: ${JSON.stringify(callRes)}`);
    }
    if (!tc.assertResult(callRes?.structuredContent)) {
      throw new Error(`Live MCP tool '${tc.name}' failed structuredContent validation`);
    }
    if (def.widgetUri && !checkedWidgets.has(def.widgetUri)) {
      const resRead = await mcpRpcCall("resources/read", { uri: def.widgetUri });
      const html = resRead?.contents?.[0]?.text ?? "";
      const expectedTitle = WIDGET_EXPECTED_TITLES[def.widgetUri];
      if (!html.includes("<div id=\"root\"></div>") || !html.includes("<script")) {
        throw new Error(`Live widget '${def.widgetUri}' did not return compiled React bundle HTML`);
      }
      if (expectedTitle && !html.includes(expectedTitle)) {
        throw new Error(`Live widget '${def.widgetUri}' missing expected title '${expectedTitle}'`);
      }
      checkedWidgets.add(def.widgetUri);
    }
    callsPassed += 1;
  }

  console.log(
    JSON.stringify({
      ok: true,
      mode: "live-mcp-e2e",
      serverUrl,
      liveToolsDiscovered: liveTools.size,
      endToEndReadOnlyToolsVerified: callsPassed,
      widgetsHtmlVerified: checkedWidgets.size,
    })
  );
}

async function callAnthropicEval(promptText, toolDefs) {
  const anthropicTools = [...toolDefs.values()].map((t) => ({
    name: t.name,
    description: t.widgetUri ? `${t.description} [Renders widget: ${t.widgetUri}]` : t.description,
    input_schema: t.input_schema || { type: "object", additionalProperties: true },
  }));

  const body = {
    model: "claude-sonnet-4-20250514",
    max_tokens: 512,
    system:
      "You are testing Stockroom's intent-driven generative UI dashboard. Choose the exact MCP tool(s) that match the user's intent without guessing tenant IDs.",
    messages: [{ role: "user", content: promptText }],
    tools: anthropicTools,
  };

  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": anthropicKey,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    throw new Error(`Anthropic API HTTP ${res.status}: ${await res.text()}`);
  }
  const data = await res.json();
  return (data.content || [])
    .filter((b) => b.type === "tool_use")
    .map((b) => ({ name: b.name, input: b.input || {} }));
}

async function main() {
  if (dryRun) {
    await runDryCheck();
    return;
  }

  if (liveMcpOnly || (!anthropicKey && mcpToken)) {
    await verifyLiveMcpEndToEnd();
    return;
  }

  if (!anthropicKey) {
    await runDryCheck();
    console.log(
      `Zero-Cost Workflow active (no ANTHROPIC_API_KEY / EVAL_MCP_TOKEN). Run '-- --live-mcp' with EVAL_MCP_TOKEN or verify live prompts in claude.ai and ChatGPT (${serverUrl}).`
    );
    return;
  }

  const tools = mcpToken ? await fetchLiveMcpToolDefs() : extractToolDefsFromSource();
  const readOnlyNames = new Set(DEFAULT_READ_ONLY_CASES.map((c) => c.name));
  let passed = 0;
  for (const p of prompts) {
    const selected = await callAnthropicEval(p.prompt, tools);
    const names = selected.map((s) => s.name);
    let ok = p.expectedTools.every((t) => names.includes(t));
    if (ok && mcpToken) {
      for (const call of selected) {
        if (readOnlyNames.has(call.name)) {
          const mcpOut = await mcpRpcCall("tools/call", { name: call.name, arguments: call.input });
          if (mcpOut?.isError) ok = false;
        }
      }
    }
    if (ok) passed += 1;
    console.log(
      `${ok ? "PASS" : "FAIL"} [${p.id}] expected=${p.expectedTools.join("+")} got=${names.join("+") || "none"}`
    );
  }
  const rate = passed / prompts.length;
  console.log(`Dashboard Eval Pass Rate: ${passed}/${prompts.length} (${(rate * 100).toFixed(1)}%), target=${serverUrl}, mcpExec=${Boolean(mcpToken)}`);
  if (rate < 0.9) process.exit(1);
}

main().catch((err) => {
  console.error("Dashboard eval failed:", err);
  process.exit(1);
});
