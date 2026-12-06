import { tracing } from "cloudflare:workers";
import { redactSecrets } from "./security";

export type ToolLogOutcome = "allowed" | "denied" | "input_required" | "error";

export interface StructuredToolLogInput {
  toolName: string;
  orgId: string;
  userId: string;
  role: string;
  durationMs: number;
  outcome: ToolLogOutcome;
  errorType?: string;
  secretsToScrub?: string[];
}

export interface StructuredToolLogRecord {
  event: "mcp.tool.call";
  timestamp: string;
  tool: string;
  orgId: string;
  userId: string;
  role: string;
  durationMs: number;
  outcome: ToolLogOutcome;
  errorType?: string;
}

/**
 * Maps an error message or outcome text to a bounded, low-cardinality `errorType` label
 * for Cloudflare Workers Logs indexing (never leaks raw messages, emails, or secrets).
 */
export function classifyErrorType(message: string): string {
  const lower = message.toLowerCase();
  if (lower.includes("oauth scope") || lower.includes("insufficient_scope")) return "insufficient_scope";
  if (lower.includes("forbidden (403)") || lower.includes("only company admins")) return "forbidden_403";
  if (lower.includes("rate limit exceeded")) return "rate_limit_exceeded";
  if (lower.includes("confirmation") || lower.includes("requeststate")) return "confirmation_required";
  if (lower.includes("not found")) return "not_found";
  if (lower.includes("invalid") || lower.includes("exceed") || lower.includes("missing")) return "validation_error";
  if (lower.includes("postgres") || lower.includes("hyperdrive") || lower.includes("sql")) return "database_error";
  return "tool_error";
}

/**
 * Formats a secret-free, PII-free structured JSON record describing one MCP tool invocation.
 */
export function formatStructuredToolLog(input: StructuredToolLogInput): StructuredToolLogRecord {
  const cleanErrorType = input.errorType
    ? redactSecrets(input.errorType, input.secretsToScrub).slice(0, 80)
    : undefined;
  return {
    event: "mcp.tool.call",
    timestamp: new Date().toISOString(),
    tool: input.toolName,
    orgId: input.orgId,
    userId: input.userId,
    role: input.role,
    durationMs: Math.max(0, Math.trunc(input.durationMs)),
    outcome: input.outcome,
    ...(cleanErrorType ? { errorType: cleanErrorType } : {}),
  };
}

/**
 * Emits a structured JSON log line to Workers Logs without logging secrets, tokens, or PII.
 */
export function emitStructuredToolLog(
  input: StructuredToolLogInput,
  sink: { log: (line: string) => void; warn: (line: string) => void; error: (line: string) => void } = console
): StructuredToolLogRecord {
  const record = formatStructuredToolLog(input);
  const line = JSON.stringify(record);
  if (record.outcome === "error") {
    sink.error(line);
  } else if (record.outcome === "denied") {
    sink.warn(line);
  } else {
    sink.log(line);
  }
  return record;
}

/**
 * Wraps an async operation in a Cloudflare Workers OpenTelemetry custom span (`tracing.enterSpan`)
 * with explicit tenant/operation attributes and automatic `ok`/`error` span status recording.
 */
export async function traceSpan<T>(
  name: string,
  attributes: Record<string, string | number | boolean>,
  fn: () => Promise<T>
): Promise<T> {
  if (typeof tracing?.enterSpan === "function") {
    return tracing.enterSpan(name, async (span) => {
      try {
        for (const [key, val] of Object.entries(attributes)) {
          span.setAttribute(key, val);
        }
        const out = await fn();
        span.setStatus({ code: "ok" });
        return out;
      } catch (err) {
        span.setStatus({
          code: "error",
          message: err instanceof Error ? err.name : "SpanError",
        });
        throw err;
      }
    });
  }
  return fn();
}
