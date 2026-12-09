import fs from "node:fs";
import path from "node:path";

const stepDir = path.resolve(import.meta.dirname, "..");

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

const fileVars = loadDotDevVars();
const anthropicKey = process.env.ANTHROPIC_API_KEY || fileVars.ANTHROPIC_API_KEY || "";
const serverUrl = process.env.EVAL_MCP_URL || fileVars.EVAL_MCP_URL || "https://learn-mcp-step-20.uneezaismailmcp.workers.dev/mcp";
const mcpToken = process.env.EVAL_MCP_TOKEN || fileVars.EVAL_MCP_TOKEN || "";
const dryRun = process.argv.includes("--dry-run");
const prompts = JSON.parse(fs.readFileSync(path.join(stepDir, "evals", "prompts.json"), "utf8"));

/**
 * Extracts registered tool metadata from `src/index.ts` statically so `--dry-run` works offline
 * without requiring API credits, and live runs can fall back cleanly if `/mcp` requires OAuth.
 */
function extractToolDefsFromSource() {
  const src = fs.readFileSync(path.join(stepDir, "src", "index.ts"), "utf8");
  const tools = [];
  const regex = /(?:registerAppTool\(\s*server,\s*|server\.registerTool\(\s*)"([a-z0-9_]+)"\s*,\s*\{([\s\S]*?)\n\s*\},\s*\r?\n\s*async/g;
  let match;
  while ((match = regex.exec(src)) !== null) {
    const name = match[1];
    const block = match[2];
    const descMatch = block.match(/description:\s*(?:\r?\n\s*)?"([^"]+)"/);
    const uriMatch = block.match(/resourceUri:\s*([A-Z0-9_]+)/);
    const uriMap = {
      KPI_CARD_URI: "ui://stockroom/kpi-card.html",
      ORDERS_TABLE_URI: "ui://stockroom/orders-table.html",
      SALES_CHART_URI: "ui://stockroom/sales-chart.html",
      ORDER_FORM_URI: "ui://stockroom/order-form.html",
      TASK_STATUS_URI: "ui://stockroom/task-status.html",
      PLAN_STATUS_URI: "ui://stockroom/plan-status.html",
    };
    tools.push({
      name,
      description: descMatch ? descMatch[1] : `Stockroom tool ${name}`,
      widgetUri: uriMatch ? uriMap[uriMatch[1]] ?? null : null,
      input_schema: { type: "object", additionalProperties: true },
    });
  }
  return tools;
}

async function fetchLiveTools() {
  if (!mcpToken) return null;
  const res = await fetch(serverUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "Mcp-Protocol-Version": "2026-07-28",
      "Mcp-Method": "tools/list",
      Authorization: `Bearer ${mcpToken}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": { name: "stockroom-evals", version: "1.0.0" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
  if (!res.ok) return null;
  const text = await res.text();
  const line = text.split(/\r?\n/).find((l) => l.startsWith("data:"))?.slice(5).trim();
  const parsed = JSON.parse(line || text);
  if (!Array.isArray(parsed?.result?.tools)) return null;
  return parsed.result.tools.map((t) => ({
    name: t.name,
    description: t.description || "",
    input_schema: t.inputSchema || { type: "object" },
    widgetUri: t._meta?.ui?.resourceUri ?? null,
  }));
}

function validateEvalDataset(toolDefs) {
  const byName = new Map(toolDefs.map((t) => [t.name, t]));
  const errors = [];
  for (const item of prompts) {
    const tool = byName.get(item.expectedTool);
    if (!tool) {
      errors.push(`${item.id}: expectedTool '${item.expectedTool}' missing from server definitions.`);
    } else if (item.expectedWidgetUri && tool.widgetUri !== item.expectedWidgetUri) {
      errors.push(`${item.id}: widget mismatch for '${item.expectedTool}' (expected ${item.expectedWidgetUri}, got ${tool.widgetUri}).`);
    }
  }
  return errors;
}

async function runChoiceOnlyEval(toolDefs) {
  const claudeTools = toolDefs.map((t) => ({
    name: t.name,
    description: t.description,
    input_schema: t.input_schema,
  }));

  const results = [];
  for (const item of prompts) {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "x-api-key": anthropicKey,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: process.env.EVAL_MODEL || "claude-sonnet-4-5-20250929",
        max_tokens: 400,
        tool_choice: { type: "auto" },
        tools: claudeTools,
        messages: [{ role: "user", content: item.prompt }],
      }),
    });
    const body = await res.json();
    const blocks = Array.isArray(body?.content) ? body.content : [];
    const toolUse = blocks.find((b) => b.type === "tool_use");
    const chosenTool = toolUse?.name ?? null;
    const chosenArgs = toolUse?.input ?? {};
    const toolMatch = chosenTool === item.expectedTool;
    const argsMatch = Object.entries(item.expectedArgsSubset ?? {}).every(
      ([k, v]) => JSON.stringify(chosenArgs?.[k]) === JSON.stringify(v)
    );
    results.push({
      id: item.id,
      expectedTool: item.expectedTool,
      chosenTool,
      toolMatch,
      argsMatch,
      pass: toolMatch && argsMatch,
    });
  }
  return results;
}

async function runConnectorReadOnlyEval() {
  if (!mcpToken) return [];
  const readPrompts = prompts.filter((p) => p.mode === "read_only").slice(0, 5);
  const results = [];
  for (const item of readPrompts) {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "x-api-key": anthropicKey,
        "anthropic-version": "2023-06-01",
        "anthropic-beta": "mcp-client-2025-11-20",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: process.env.EVAL_MODEL || "claude-sonnet-4-5-20250929",
        max_tokens: 600,
        mcp_servers: [
          {
            type: "url",
            url: serverUrl,
            name: "stockroom-step-20",
            authorization_token: mcpToken,
          },
        ],
        messages: [{ role: "user", content: item.prompt }],
      }),
    });
    const body = await res.json();
    const blocks = Array.isArray(body?.content) ? body.content : [];
    const mcpCall = blocks.find((b) => b.type === "mcp_tool_use");
    results.push({
      id: item.id,
      expectedTool: item.expectedTool,
      calledTool: mcpCall?.name ?? null,
      pass: mcpCall?.name === item.expectedTool,
    });
  }
  return results;
}

const liveTools = await fetchLiveTools().catch(() => null);
const toolDefs = liveTools ?? extractToolDefsFromSource();
const datasetErrors = validateEvalDataset(toolDefs);

if (datasetErrors.length > 0) {
  console.error("Eval dataset validation failed:\n" + datasetErrors.join("\n"));
  process.exit(1);
}

console.log(`Validated ${prompts.length} eval prompts across ${toolDefs.length} MCP tools (source: ${liveTools ? "live tools/list" : "static tool definitions"}).`);

if (dryRun || !anthropicKey) {
  console.log(
    anthropicKey
      ? "Dry-run mode (--dry-run): skipped live Claude API calls."
      : "No ANTHROPIC_API_KEY configured (Zero-Cost Workflow): complete manual 30-prompt pass in claude.ai, Claude Desktop, and ChatGPT and record results in evals/results.md."
  );
  process.exit(0);
}

console.log("=== Part 1: Choice-Only Eval (tools/list -> Claude API) ===");
const part1 = await runChoiceOnlyEval(toolDefs);
const p1Passed = part1.filter((r) => r.pass).length;
console.log(`Choice-Only Eval: ${p1Passed}/${part1.length} passed.`);
for (const r of part1) {
  console.log(`  ${r.pass ? "PASS" : "FAIL"} [${r.id}] expected=${r.expectedTool} chosen=${r.chosenTool}`);
}

const minPassRate = Number(process.env.MIN_EVAL_PASS_RATE ?? "0.95");
const passRate = part1.length > 0 ? p1Passed / part1.length : 0;
if (passRate < minPassRate) {
  console.error(`RELEASE BLOCKED: Choice-Only Eval pass rate ${(passRate * 100).toFixed(1)}% is below required ${(minPassRate * 100).toFixed(1)}%.`);
  process.exit(1);
}

console.log("=== Part 2: Read-Only Live MCP Connector Eval ===");
const part2 = await runConnectorReadOnlyEval();
const p2Passed = part2.filter((r) => r.pass).length;
console.log(`Connector Read-Only Eval: ${p2Passed}/${part2.length} executed.`);
if (part2.length > 0 && p2Passed < part2.length) {
  console.error(`RELEASE BLOCKED: Read-only live MCP connector eval failed (${p2Passed}/${part2.length}).`);
  process.exit(1);
}
