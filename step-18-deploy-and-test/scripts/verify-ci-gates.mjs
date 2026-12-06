import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

function verifyEvalResults() {
  const resultsPath = path.join(rootDir, "evals", "results.md");
  assert(fs.existsSync(resultsPath), "Missing evals/results.md baseline evidence file.");
  const content = fs.readFileSync(resultsPath, "utf8");
  const lines = content.split(/\r?\n/);

  const rowMap = new Map();
  for (const line of lines) {
    if (!line.startsWith("| E")) continue;
    const cols = line
      .split("|")
      .slice(1, -1)
      .map((c) => c.trim());
    if (cols.length < 10) continue;
    const [id, , , , , offlineCheck, , claudeFinal, , chatgptFinal] = cols;
    assert(
      !/pending|fail/i.test(line),
      `Eval baseline row ${id} contains Pending/FAIL status and cannot promote to production.`
    );
    assert(
      claudeFinal.startsWith("PASS") && chatgptFinal.startsWith("PASS"),
      `Eval baseline row ${id} must record PASS for both Claude Final and ChatGPT Final.`
    );
    assert(
      /verified/i.test(offlineCheck),
      `Eval baseline row ${id} must confirm offline tool/widget verification.`
    );
    rowMap.set(id, true);
  }

  for (let i = 1; i <= 30; i += 1) {
    const id = `E${String(i).padStart(2, "0")}`;
    assert(rowMap.has(id), `Missing eval baseline row ${id} in evals/results.md.`);
  }
  return rowMap.size;
}

function verifyCrossClientPlan() {
  const planPath = path.join(rootDir, "CROSS_CLIENT_TEST_PLAN.md");
  assert(fs.existsSync(planPath), "Missing CROSS_CLIENT_TEST_PLAN.md.");
  const lines = fs.readFileSync(planPath, "utf8").split(/\r?\n/);

  let onboardingChecked = 0;
  const checkedTests = new Set();

  for (const line of lines) {
    if (
      line.startsWith("| Add custom MCP connector") ||
      line.startsWith("| Complete Better Auth login") ||
      line.startsWith("| Switch environment")
    ) {
      const cols = line
        .split("|")
        .slice(1, -1)
        .map((c) => c.trim());
      assert(
        cols[1]?.startsWith("[x]") && cols[2]?.startsWith("[x]") && cols[3]?.startsWith("[x]"),
        `Onboarding check incomplete across clients: ${cols[0]}`
      );
      onboardingChecked += 1;
    }

    const match = /^\|\s*\*\*(T\d{2})\*\*\s*\|/.exec(line);
    if (match) {
      const cols = line
        .split("|")
        .slice(1, -1)
        .map((c) => c.trim());
      assert(
        cols[4]?.startsWith("[x]"),
        `Primary client claude.ai check ${match[1]} is not marked [x] in CROSS_CLIENT_TEST_PLAN.md.`
      );
      checkedTests.add(match[1]);
    }
  }

  assert(onboardingChecked === 3, `Expected 3 onboarding rows checked across all clients, got ${onboardingChecked}.`);
  for (let i = 1; i <= 12; i += 1) {
    const id = `T${String(i).padStart(2, "0")}`;
    assert(checkedTests.has(id), `Missing ${id} check in CROSS_CLIENT_TEST_PLAN.md.`);
  }
  return checkedTests.size;
}

function main() {
  if (process.env.REQUIRE_LIVE_ANTHROPIC_EVALS === "true" && !process.env.ANTHROPIC_API_KEY) {
    throw new Error(
      "REQUIRE_LIVE_ANTHROPIC_EVALS=true requires ANTHROPIC_API_KEY to be configured; dry-run exception is disabled."
    );
  }

  if (!process.env.ANTHROPIC_API_KEY) {
    assert(
      process.env.ZERO_COST_MANUAL_EVAL_APPROVED === "true",
      "ANTHROPIC_API_KEY is unset and ZERO_COST_MANUAL_EVAL_APPROVED != 'true'. Refusing silent dry-run pass."
    );
  }

  const evalCount = verifyEvalResults();
  const testCount = verifyCrossClientPlan();

  const releasePath = path.join(rootDir, "RELEASE.md");
  const releaseContent = fs.readFileSync(releasePath, "utf8");
  assert(
    /production/i.test(releaseContent) && /approval/i.test(releaseContent),
    "RELEASE.md must document manual production approval gate."
  );

  console.log(
    JSON.stringify({
      ok: true,
      mode: process.env.ANTHROPIC_API_KEY ? "live-anthropic-api" : "zero-cost-manual-approved",
      evalBaselineRowsVerified: evalCount,
      primaryClientTestsVerified: testCount,
      requiresManualProductionApproval: true,
    })
  );
}

try {
  main();
} catch (err) {
  console.error("CI release gate verification FAILED:", err instanceof Error ? err.message : err);
  process.exit(1);
}
