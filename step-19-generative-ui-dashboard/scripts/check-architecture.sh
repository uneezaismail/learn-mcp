#!/usr/bin/env bash
# Architecture boundary check for Step 19 (enforces rules in ARCHITECTURE.md).
#
# What static search CANNOT catch (and why Vitest + Evals + RLS still run alongside this check):
# - Dynamic property lookups such as `env["BETTER_AUTH_SECRET"]` or aliased bindings
# - Runtime string concatenation like `"or" + "g:" + id` instead of `"org:"`
# - Semantic logic bugs (e.g., forgetting to re-verify D1 membership inside a helper)
# - Tool description ambiguity (caught by npm run evals) or SQL RLS bypasses (caught by db:verify-rls)

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

FAILURES=0

fail_rule() {
  local rule="$1"
  local file="$2"
  local line="$3"
  local detail="$4"
  echo "FAIL [$rule] $file:$line -> $detail" >&2
  FAILURES=$((FAILURES + 1))
}

# Pre-flight: fail if any required directory is missing or empty.
for required_dir in src widgets evals scripts test; do
  if [ ! -d "$required_dir" ]; then
    echo "FAIL [PREFLIGHT] Required directory '$required_dir/' is missing." >&2
    exit 1
  fi
  if [ -z "$(find "$required_dir" -maxdepth 3 -type f 2>/dev/null | head -n 1)" ]; then
    echo "FAIL [PREFLIGHT] Required directory '$required_dir/' contains no files." >&2
    exit 1
  fi
done

report_matches() {
  local rule="$1"
  local msg="$2"
  local pattern="$3"
  local skip_comments="${4:-yes}"
  shift 4
  local targets=("$@")
  local out status
  set +e
  out="$(grep -rnE "$pattern" "${targets[@]}" 2>/dev/null)"
  status=$?
  set -e
  if [ "$status" -eq 2 ]; then
    echo "FAIL [$rule] Search error running grep for pattern: $pattern" >&2
    exit 1
  fi
  if [ "$status" -eq 0 ] && [ -n "$out" ]; then
    while IFS= read -r hit; do
      local f l content
      f="${hit%%:*}"
      local rest="${hit#*:}"
      l="${rest%%:*}"
      content="${rest#*:}"
      if [ "$skip_comments" = "yes" ] && [[ "$content" =~ ^[[:space:]]*(\*|//|/\*) ]]; then
        continue
      fi
      fail_rule "$rule" "$f" "$l" "$msg ($content)"
    done <<< "$out"
  fi
}

mapfile -t SRC_NON_DB < <(find src -maxdepth 3 -name '*.ts' ! -path 'src/db.ts' ! -path 'src/generated/*')
mapfile -t SRC_NON_TENANT < <(find src -maxdepth 3 -name '*.ts' ! -path 'src/tenant.ts' ! -path 'src/generated/*')
mapfile -t SRC_NO_SECRET_ENV < <(find src -maxdepth 3 -name '*.ts' \
  ! -path 'src/auth.ts' \
  ! -path 'src/security.ts' \
  ! -path 'src/tenant.ts' \
  ! -path 'src/db.ts' \
  ! -path 'src/events.ts' \
  ! -path 'src/tasks.ts' \
  ! -path 'src/workflows.ts' \
  ! -path 'src/generated/*')
mapfile -t ALL_SRC_TS < <(find src -maxdepth 3 -name '*.ts' ! -path 'src/generated/*')
mapfile -t WIDGET_FILES < <(find widgets -maxdepth 3 \( -name '*.ts' -o -name '*.tsx' \))

# Rule 1: Only src/db.ts may import pg, call new Client(, open Postgres transactions, or call set_config('app.tenant_id').
report_matches "Rule 1 (Single DB Module)" "Direct pg driver / transaction / set_config outside src/db.ts" \
  "from [\"']pg[\"']|require\([\"']pg[\"']\)|new Client\(|query\([\"']BEGIN[\"']\)|set_config\(['\"]app\.tenant_id" \
  "yes" "${SRC_NON_DB[@]}" "${WIDGET_FILES[@]}"

# Rule 2: Only src/tenant.ts may construct 'org:...' KV keys or Durable Object names.
report_matches "Rule 2 (Tenant Helper Exclusivity)" "Raw 'org:' tenant key/DO prefix outside src/tenant.ts" \
  "[\"'\`]org:" \
  "yes" "${SRC_NON_TENANT[@]}" "${WIDGET_FILES[@]}"

# Rule 3a: Secret env reads forbidden outside approved core modules.
report_matches "Rule 3 (Scoped env Secret Reads)" "Direct env secret lookup outside allowed modules" \
  "env\.(BETTER_AUTH_SECRET|REQUEST_STATE_SECRET|DATABASE_URL|ENTERPRISE_DATABASE_URL)\b" \
  "yes" "${SRC_NO_SECRET_ENV[@]}" "${WIDGET_FILES[@]}"

# Rule 3b: No hardcoded secret or credential literals anywhere in src/ or widgets/ (even comments).
# Note: src/security.ts intentionally mentions regex pattern npg_[A-Za-z0-9_-]+ for redaction, so match real key shapes >= 8 chars or dev webhook fallbacks.
report_matches "Rule 3 (No Hardcoded Secrets)" "Hardcoded secret literal or dev secret fallback detected" \
  "step-1[0-9]-dev-(webhook|fallback)-secret|sk_(live|test)_[A-Za-z0-9]{8,}|npg_[A-Za-z0-9_-]{8,}" \
  "no" "${ALL_SRC_TS[@]}" "${WIDGET_FILES[@]}"

# Rule 4a: widgets/ may never import src/, pg, node:*, cloudflare:*, or better-auth.
report_matches "Rule 4 (Widget Isolation)" "Forbidden server/DB/node import inside widgets/" \
  "from [\"'](\.\./.*src/|pg|node:|cloudflare:|better-auth|@better-auth)" \
  "yes" "${WIDGET_FILES[@]}"

# Rule 4b: src/ may never import raw widgets/*.tsx, deprecated McpAgent, or client-specific window.openai.
report_matches "Rule 4 (Portable Server & UI Boundary)" "Direct widget TSX import, deprecated McpAgent, or window.openai usage" \
  "from [\"']\.\.?/widgets/|class .*extends McpAgent|\bMcpAgent\b|window\.openai" \
  "yes" "${ALL_SRC_TS[@]}"

# Rule 4c: No tool inputSchema may expose orgId, org_id, userId, or user_id fields.
# Inspect lines inside inputSchema: z.object({ ... }) blocks across src/index.ts.
while IFS= read -r schema_hit; do
  [ -z "$schema_hit" ] && continue
  line_no="${schema_hit%%:*}"
  text="${schema_hit#*:}"
  fail_rule "Rule 4 (No Tenant ID in Tool Schema)" "src/index.ts" "$line_no" "Forbidden tenant field in tool inputSchema ($text)"
done < <(node -e '
  const fs = require("fs");
  const lines = fs.readFileSync("src/index.ts", "utf8").split(/\r?\n/);
  let inInputSchema = false;
  let depth = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!inInputSchema && /inputSchema\s*:\s*z\.object\s*\(/.test(line)) {
      inInputSchema = true;
      depth = 0;
    }
    if (inInputSchema) {
      for (const ch of line) {
        if (ch === "(" || ch === "{") depth++;
        else if (ch === ")" || ch === "}") depth--;
      }
      if (/^\s*(orgId|org_id|userId|user_id)\s*:/.test(line)) {
        console.log(`${i + 1}:${line.trim()}`);
      }
      if (depth <= 0 && !/inputSchema\s*:/.test(line)) {
        inInputSchema = false;
      }
    }
  }
')

if [ "$FAILURES" -gt 0 ]; then
  echo "Architecture check FAILED with $FAILURES violation(s)." >&2
  exit 1
fi

echo "PASS: All ARCHITECTURE.md boundary rules verified across src/ and widgets/."
