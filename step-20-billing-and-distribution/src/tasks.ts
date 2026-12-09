import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { resolveTenantContext, type AuthEnv } from "./auth";
import { forTenant, type DbEnv, type SqlRunner } from "./db";
import type { TenantContext } from "./tenant";
import {
  TASK_INPUT_UPDATE_EVENT_TYPE,
  type ReportStatusRecord,
  type SalesReportWorkflowParams,
  cancelReportRunRecord,
  getReportRecordForOrg,
  verifyTaskRequestState,
} from "./workflows";

export const TASKS_EXTENSION_ID = "io.modelcontextprotocol/tasks";
export const TASK_DEFAULT_POLL_INTERVAL_MS = 2000;
export const TASK_DEFAULT_TTL_MS = 86_400_000; // 24 hours

export type McpTaskLifecycleStatus =
  | "working"
  | "input_required"
  | "completed"
  | "failed"
  | "cancelled";

export interface TasksExtensionContext {
  env: Partial<AuthEnv & DbEnv & { BETTER_AUTH_SECRET: string; SALES_REPORT_WORKFLOW?: Workflow<SalesReportWorkflowParams> }>;
  tenantCtx: TenantContext;
  sqlRunnerOverride?: SqlRunner;
}

export function mapReportStatusToTaskStatus(status: ReportStatusRecord["status"]): McpTaskLifecycleStatus {
  switch (status) {
    case "queued":
    case "computing":
    case "awaiting_approval":
      return "working";
    case "input_required":
      return "input_required";
    case "published":
      return "completed";
    case "cancelled":
    case "rejected":
      return "cancelled";
    case "refused":
    case "timed_out":
    case "failed":
    default:
      return "failed";
  }
}

export function formatMcpTaskResult(record: ReportStatusRecord) {
  const taskStatus = mapReportStatusToTaskStatus(record.status);
  const statusMessage =
    record.cancelledReason ??
    record.refusalReason ??
    record.errorReason ??
    `${record.stageLabel} (${record.progressPct}%)`;

  const baseTask = {
    taskId: record.runId,
    status: taskStatus,
    statusMessage,
    createdAt: record.createdAt,
    lastUpdatedAt: record.updatedAt,
    ttl: TASK_DEFAULT_TTL_MS,
    pollInterval: TASK_DEFAULT_POLL_INTERVAL_MS,
    progress: {
      percent: record.progressPct,
      stage: record.currentStep,
      label: record.stageLabel,
    },
    ...(record.inputRequests ? { inputRequests: record.inputRequests } : {}),
    ...(record.requestState ? { requestState: record.requestState } : {}),
  };

  if (taskStatus === "completed" && record.summary) {
    return {
      ...baseTask,
      result: {
        content: [
          {
            type: "text" as const,
            text:
              `Sales report '${record.runId}' (${record.startDate ?? record.reportYear} to ${record.endDate ?? record.reportYear}) completed: ` +
              `${record.summary.totalOrders} order(s), ${record.summary.totalUnits} unit(s), total revenue ${record.summary.totalRevenue.toFixed(2)}.`,
          },
        ],
        structuredContent: { ...record },
      },
    };
  }

  return baseTask;
}

const GetTaskParamsSchema = z.object({
  taskId: z.string().min(4).max(120),
});

const CancelTaskParamsSchema = z.object({
  taskId: z.string().min(4).max(120),
});

const UpdateTaskParamsSchema = z.object({
  taskId: z.string().min(4).max(120),
  requestState: z.string().optional(),
  inputResponses: z
    .array(
      z.object({
        action: z.enum(["accept", "decline", "cancel"]).optional(),
        content: z.record(z.string(), z.unknown()).optional(),
      })
    )
    .optional(),
  confirm: z.boolean().optional(),
});

/**
 * Checks whether the client advertised `io.modelcontextprotocol/tasks` support on initialize/request.
 */
export function clientSupportsTasks(extra?: { clientCapabilities?: unknown }): boolean {
  const caps = extra?.clientCapabilities as
    | { extensions?: Record<string, unknown>; tasks?: unknown }
    | undefined;
  if (!caps) return false;
  return Boolean(caps.extensions?.[TASKS_EXTENSION_ID] !== undefined || caps.tasks !== undefined);
}

/**
 * Attaches the standard `io.modelcontextprotocol/tasks` extension (`tasks/get`, `tasks/update`,
 * `tasks/cancel`, and 2025-11-25 `tasks/result` interop) backed by Step 13's Cloudflare Workflow
 * and `public.reports` under Forced RLS.
 */
export function attachStockroomTasksExtension(
  mcp: McpServer,
  getContext: () => TasksExtensionContext
): void {
  const server = mcp.server;
  server.assertCanSetRequestHandler("tasks/get");
  server.assertCanSetRequestHandler("tasks/update");
  server.assertCanSetRequestHandler("tasks/cancel");
  server.assertCanSetRequestHandler("tasks/result");

  const runScopedLookup = async (taskId: string): Promise<ReportStatusRecord | null> => {
    const ctx = getContext();
    let engineStatus: string | null = null;
    if (ctx.env.SALES_REPORT_WORKFLOW) {
      try {
        const instance = await ctx.env.SALES_REPORT_WORKFLOW.get(taskId);
        const st = await instance.status();
        engineStatus = st.status;
      } catch {
        engineStatus = null;
      }
    }

    return forTenant(
      ctx.env,
      ctx.tenantCtx,
      (tx) => getReportRecordForOrg(tx, ctx.tenantCtx.orgId, taskId, engineStatus),
      ctx.sqlRunnerOverride
    );
  };

  server.setRequestHandler("tasks/get", { params: GetTaskParamsSchema }, async (params) => {
    const record = await runScopedLookup(params.taskId);
    if (!record) {
      // Uniform error for missing OR cross-company task IDs (no existence leak)
      throw new Error(`Task '${params.taskId}' was not found.`);
    }
    return formatMcpTaskResult(record);
  });

  server.setRequestHandler("tasks/result", { params: GetTaskParamsSchema }, async (params) => {
    const record = await runScopedLookup(params.taskId);
    if (!record) {
      throw new Error(`Task '${params.taskId}' was not found.`);
    }
    const formatted = formatMcpTaskResult(record);
    if ("result" in formatted && formatted.result) {
      return formatted.result;
    }
    return {
      isError: formatted.status === "failed" || formatted.status === "cancelled",
      content: [
        {
          type: "text" as const,
          text: `Task '${record.runId}' is '${formatted.status}': ${formatted.statusMessage}`,
        },
      ],
      structuredContent: formatted,
    };
  });

  server.setRequestHandler("tasks/cancel", { params: CancelTaskParamsSchema }, async (params) => {
    const ctx = getContext();
    const record = await runScopedLookup(params.taskId);
    if (!record) {
      throw new Error(`Task '${params.taskId}' was not found.`);
    }

    const currentTaskStatus = mapReportStatusToTaskStatus(record.status);
    if (currentTaskStatus === "completed" || currentTaskStatus === "cancelled" || currentTaskStatus === "failed") {
      throw new Error(`Cannot cancel task '${params.taskId}' because it is already '${currentTaskStatus}'.`);
    }

    if (ctx.env.SALES_REPORT_WORKFLOW) {
      try {
        const instance = await ctx.env.SALES_REPORT_WORKFLOW.get(params.taskId);
        await instance.terminate();
      } catch {
        // Instance may already be terminated or mocked in local tests; DB record still marks cancelled.
      }
    }

    const reason = `Cancelled by ${ctx.tenantCtx.userId} via tasks/cancel.`;
    await forTenant(
      ctx.env,
      ctx.tenantCtx,
      (tx) => cancelReportRunRecord(tx, ctx.tenantCtx.orgId, params.taskId, reason),
      ctx.sqlRunnerOverride
    );

    const updated = await runScopedLookup(params.taskId);
    return updated ? formatMcpTaskResult(updated) : { taskId: params.taskId, status: "cancelled" as const };
  });

  server.setRequestHandler("tasks/update", { params: UpdateTaskParamsSchema }, async (params) => {
    const ctx = getContext();
    const record = await runScopedLookup(params.taskId);
    if (!record) {
      throw new Error(`Task '${params.taskId}' was not found.`);
    }

    if (record.startedByUserId !== ctx.tenantCtx.userId) {
      throw new Error("Forbidden: only the user who started this task may submit tasks/update input.");
    }

    if (record.status !== "input_required") {
      throw new Error(`Task '${params.taskId}' is '${mapReportStatusToTaskStatus(record.status)}', not awaiting input.`);
    }

    if (params.requestState) {
      const check = await verifyTaskRequestState(
        ctx.env.BETTER_AUTH_SECRET ?? "",
        params.requestState,
        {
          orgId: ctx.tenantCtx.orgId,
          userId: ctx.tenantCtx.userId,
          taskId: params.taskId,
          nonce: record.requestStateNonce,
        }
      );
      if (!check.ok) {
        throw new Error(check.error);
      }
    }

    // Re-check live D1 membership right before resuming the waiting Workflow
    if (ctx.env.DB) {
      const liveAuth = await resolveTenantContext(
        ctx.env as AuthEnv,
        ctx.tenantCtx.userId,
        ctx.tenantCtx.orgId
      );
      if ("error" in liveAuth) {
        const cancelReason = `Cancelled while waiting in input_required: ${liveAuth.error}`;
        if (ctx.env.SALES_REPORT_WORKFLOW) {
          try {
            const inst = await ctx.env.SALES_REPORT_WORKFLOW.get(params.taskId);
            await inst.terminate();
          } catch {
            // ignore
          }
        }
        await forTenant(
          ctx.env,
          ctx.tenantCtx,
          (tx) => cancelReportRunRecord(tx, ctx.tenantCtx.orgId, params.taskId, cancelReason),
          ctx.sqlRunnerOverride
        );
        const cancelledRec = await runScopedLookup(params.taskId);
        return cancelledRec
          ? formatMcpTaskResult(cancelledRec)
          : { taskId: params.taskId, status: "cancelled" as const, statusMessage: cancelReason };
      }
    }

    const firstResponse = params.inputResponses?.[0];
    const confirmed =
      params.confirm !== undefined
        ? params.confirm
        : firstResponse?.action === "decline" || firstResponse?.action === "cancel"
          ? false
          : firstResponse?.content?.confirmLargeReport !== undefined
            ? Boolean(firstResponse.content.confirmLargeReport)
            : true;

    if (!confirmed) {
      const cancelReason = "Cancelled: user declined confirmation for the multi-year report.";
      if (ctx.env.SALES_REPORT_WORKFLOW) {
        try {
          const inst = await ctx.env.SALES_REPORT_WORKFLOW.get(params.taskId);
          await inst.sendEvent({
            type: TASK_INPUT_UPDATE_EVENT_TYPE,
            payload: {
              confirmed: false,
              respondedByUserId: ctx.tenantCtx.userId,
              respondedByOrgId: ctx.tenantCtx.orgId,
            },
          });
        } catch {
          // fallback cancel
        }
      }
      await forTenant(
        ctx.env,
        ctx.tenantCtx,
        (tx) => cancelReportRunRecord(tx, ctx.tenantCtx.orgId, params.taskId, cancelReason),
        ctx.sqlRunnerOverride
      );
      const cancelledRec = await runScopedLookup(params.taskId);
      return cancelledRec ? formatMcpTaskResult(cancelledRec) : { taskId: params.taskId, status: "cancelled" as const };
    }

    if (ctx.env.SALES_REPORT_WORKFLOW) {
      const instance = await ctx.env.SALES_REPORT_WORKFLOW.get(params.taskId);
      await instance.sendEvent({
        type: TASK_INPUT_UPDATE_EVENT_TYPE,
        payload: {
          confirmed: true,
          respondedByUserId: ctx.tenantCtx.userId,
          respondedByOrgId: ctx.tenantCtx.orgId,
        },
      });
    }

    return {
      taskId: params.taskId,
      status: "working" as const,
      statusMessage: "Confirmation received; resuming multi-year sales report.",
      pollInterval: TASK_DEFAULT_POLL_INTERVAL_MS,
    };
  });

  server.registerCapabilities({
    extensions: {
      [TASKS_EXTENSION_ID]: {
        get: true,
        update: true,
        cancel: true,
      },
    },
  });
}
