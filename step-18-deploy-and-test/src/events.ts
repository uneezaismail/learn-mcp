import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { resolveTenantContext, type AuthEnv } from "./auth";
import { assertPublicHttpsUrl, safePublicHttpsFetch } from "./cimd-fetch";
import {
  assertQueryIncludesOrgFilter,
  forTenant,
  type CreateOrderInput,
  type DbEnv,
  type SqlRunner,
  createOrder,
} from "./db";
import { resolveOrgTierFromD1 } from "./imports";
import { traceSpan } from "./observability";
import {
  createTenantEnvelope,
  type TenantContext,
  type TenantEnvelope,
} from "./tenant";
import {
  getUserStateStub,
  type EventDeliveryMode,
  type EventSubscriptionRecord,
  type SupportedEventType,
  type UserState,
} from "./user-state";

export const EVENTS_EXTENSION_ID = "io.modelcontextprotocol/events";
export const EVENTS_QUEUE_NAME = "learn-mcp-step-18-events";
export const EVENTS_DLQ_NAME = "learn-mcp-step-18-events-dlq";
export const EVENT_POLL_INTERVAL_MS = 2000;
export const EVENT_SUBSCRIPTION_DEFAULT_TTL_MS = 86_400_000; // 24 hours

export const SUPPORTED_EVENT_TYPES = ["order.created", "sales.threshold_reached"] as const;
export const EVENT_DELIVERY_MODES = ["poll", "push", "webhook"] as const;

export const EVENT_TYPE_ZOD = z.enum(SUPPORTED_EVENT_TYPES);
export const DELIVERY_MODE_ZOD = z.enum(EVENT_DELIVERY_MODES);

/**
 * Payload schema for `order.created`.
 * Intentionally carries only IDs, order total, currency, and customer display name
 * (never email, phone, address, or raw personal records) so models stay safe from PII exposure
 * and must treat customerName as untrusted data.
 */
export interface OrderCreatedPayload {
  eventId: string;
  eventType: "order.created";
  orgId: string;
  orderId: string;
  orderDate: string;
  total: number;
  currency: string;
  customerId: string;
  customerName: string;
  itemCount: number;
  occurredAt: string;
}

/**
 * Payload schema for `sales.threshold_reached`.
 * Emitted at most once per `(orgId, month, threshold)` when cumulative monthly sales
 * reach or cross `public.company_settings.sales_threshold`.
 */
export interface SalesThresholdReachedPayload {
  eventId: string;
  eventType: "sales.threshold_reached";
  orgId: string;
  month: string;
  monthlyTotal: number;
  threshold: number;
  currency: string;
  triggeringOrderId: string;
  occurredAt: string;
}

export type StockroomEventPayload = OrderCreatedPayload | SalesThresholdReachedPayload;

export interface OutboxEventRecord {
  orgId: string;
  eventId: string;
  seq: number;
  eventType: SupportedEventType;
  payload: StockroomEventPayload;
  startedByUserId: string;
  status: "pending" | "queued" | "delivered" | "dlq";
  deliveryAttempts: number;
  lastError: string | null;
  deliveredAt: string | null;
  createdAt: string;
}

export interface EventOutboxQueueMessage {
  kind: "event_outbox_dispatch";
  eventId: string;
  envelope: TenantEnvelope;
}

export interface EventSuggestedFollowUp {
  tool: "generate_sales_report" | "list_orders";
  arguments: Record<string, unknown>;
  widgetUri: string;
  reason: string;
}

export const EVENT_CATALOG_DEFINITIONS = [
  {
    name: "order.created" as const,
    title: "Order Created",
    description:
      "Fired whenever create_order or submit_draft commits a new sales order. Carries orderId, total, currency, customerId, and customerName (no personal contact data).",
    deliveryModes: [...EVENT_DELIVERY_MODES],
    inputSchema: {
      type: "object",
      properties: {
        minTotal: { type: "number", minimum: 0 },
      },
      additionalProperties: false,
    },
    payloadSchema: {
      type: "object",
      properties: {
        eventId: { type: "string" },
        eventType: { type: "string", const: "order.created" },
        orgId: { type: "string" },
        orderId: { type: "string" },
        orderDate: { type: "string" },
        total: { type: "number" },
        currency: { type: "string" },
        customerId: { type: "string" },
        customerName: { type: "string" },
        itemCount: { type: "integer" },
        occurredAt: { type: "string" },
      },
      required: ["eventId", "eventType", "orgId", "orderId", "total", "currency", "customerName"],
    },
  },
  {
    name: "sales.threshold_reached" as const,
    title: "Monthly Sales Threshold Reached",
    description:
      "Fired once per month when a company's cumulative monthly sales reach or cross its configured sales_threshold in company_settings.",
    deliveryModes: [...EVENT_DELIVERY_MODES],
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    payloadSchema: {
      type: "object",
      properties: {
        eventId: { type: "string" },
        eventType: { type: "string", const: "sales.threshold_reached" },
        orgId: { type: "string" },
        month: { type: "string" },
        monthlyTotal: { type: "number" },
        threshold: { type: "number" },
        currency: { type: "string" },
        triggeringOrderId: { type: "string" },
        occurredAt: { type: "string" },
      },
      required: ["eventId", "eventType", "orgId", "month", "monthlyTotal", "threshold"],
    },
  },
];

export interface EventsRuntimeEnv extends Partial<AuthEnv & DbEnv> {
  USER_STATE?: DurableObjectNamespace<UserState>;
  EVENTS_QUEUE?: Queue<EventOutboxQueueMessage>;
  BETTER_AUTH_SECRET?: string;
}

export interface EventsExtensionContext {
  env: EventsRuntimeEnv;
  tenantCtx: TenantContext;
  sqlRunnerOverride?: SqlRunner;
}

function roundMoney(value: number): number {
  return Math.round(value * 100) / 100;
}

function sanitizeEventPayload(raw: StockroomEventPayload): StockroomEventPayload {
  if ("customerName" in raw && typeof raw.customerName === "string") {
    return {
      ...raw,
      customerName: raw.customerName
        .replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, " ")
        .replace(/[\u0000-\u001F\u007F]/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 500),
    };
  }
  return raw;
}

function parseEventRow(row: Record<string, unknown>): OutboxEventRecord {
  const parsed =
    typeof row.payload_json === "string"
      ? (JSON.parse(row.payload_json) as StockroomEventPayload)
      : (row.payload_json as StockroomEventPayload);
  return {
    orgId: String(row.org_id),
    eventId: String(row.event_id),
    seq: Number(row.seq ?? 0),
    eventType: String(row.event_type) as SupportedEventType,
    payload: sanitizeEventPayload(parsed),
    startedByUserId: String(row.started_by_user_id),
    status: String(row.status) as OutboxEventRecord["status"],
    deliveryAttempts: Number(row.delivery_attempts ?? 0),
    lastError: row.last_error ? String(row.last_error) : null,
    deliveredAt: row.delivered_at ? String(row.delivered_at) : null,
    createdAt: String(row.created_at),
  };
}

async function signWebhookPayload(secret: string, timestamp: string, body: string): Promise<string> {
  if (!secret || secret.trim().length < 16) {
    throw new Error("Webhook signing secret (BETTER_AUTH_SECRET) is not configured.");
  }
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const mac = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`${timestamp}.${body}`)
  );
  return Array.from(new Uint8Array(mac))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Executes `createOrder` and inserts matching domain events into `public.event_outbox`
 * inside the exact same Postgres transaction so rolled-back orders never emit events
 * and committed writes never lose their events even if Queue publishing temporarily fails.
 */
export async function createOrderWithOutbox(
  env: EventsRuntimeEnv,
  tenantCtx: TenantContext,
  input: CreateOrderInput,
  sqlRunnerOverride?: SqlRunner
): Promise<{
  order: Awaited<ReturnType<typeof createOrder>>;
  emittedEvents: OutboxEventRecord[];
  queuedCount: number;
}> {
  const txResult = await forTenant(
    env,
    tenantCtx,
    async (runSql) => {
      const order = await createOrder(runSql, tenantCtx.orgId, input);
      if (order.deduplicated) {
        return { order, emittedEvents: [] as OutboxEventRecord[] };
      }

      const occurredAt = new Date().toISOString();
      const settingsSql = `SELECT currency, sales_threshold::float AS sales_threshold
         FROM public.company_settings
         WHERE org_id = $1
         LIMIT 1`;
      assertQueryIncludesOrgFilter(settingsSql, "createOrderWithOutbox.settings");
      const settingsRows = await runSql(settingsSql, [tenantCtx.orgId]);
      const currency = settingsRows[0]?.currency ? String(settingsRows[0].currency) : "PKR";
      const threshold = Number(settingsRows[0]?.sales_threshold ?? 1000);

      const emitted: OutboxEventRecord[] = [];
      const orderEventId = `evt_${crypto.randomUUID().replace(/-/g, "").slice(0, 18)}`;
      const orderPayload: OrderCreatedPayload = {
        eventId: orderEventId,
        eventType: "order.created",
        orgId: tenantCtx.orgId,
        orderId: order.orderId,
        orderDate: order.orderDate,
        total: order.orderTotal,
        currency,
        customerId: order.customerId,
        customerName: order.customerName,
        itemCount: order.itemCount,
        occurredAt,
      };

      const insOrderEvtSql = `INSERT INTO public.event_outbox (
           org_id, event_id, event_type, payload_json, started_by_user_id, status
         ) VALUES ($1, $2, 'order.created', $3::jsonb, $4, 'pending')
         RETURNING org_id, event_id, seq, event_type, payload_json, started_by_user_id,
                   status, delivery_attempts, last_error, delivered_at, created_at`;
      assertQueryIncludesOrgFilter(insOrderEvtSql, "createOrderWithOutbox.insertOrderEvent");
      const orderEvtRows = await runSql(insOrderEvtSql, [
        tenantCtx.orgId,
        orderEventId,
        JSON.stringify(orderPayload),
        tenantCtx.userId,
      ]);
      if (orderEvtRows.length > 0) {
        emitted.push(parseEventRow(orderEvtRows[0]));
      }

      // Compute monthly revenue total in the same transaction to evaluate sales.threshold_reached.
      const month = order.orderDate.slice(0, 7);
      const monthTotalSql = `SELECT COALESCE(SUM(oi.quantity * oi.unit_price), 0)::float AS monthly_total
         FROM public.orders o
         JOIN public.order_items oi
           ON oi.org_id = o.org_id AND oi.order_id = o.order_id
         WHERE o.org_id = $1
           AND TO_CHAR(o.order_date, 'YYYY-MM') = $2`;
      assertQueryIncludesOrgFilter(monthTotalSql, "createOrderWithOutbox.monthTotal");
      const monthTotalRows = await runSql(monthTotalSql, [tenantCtx.orgId, month]);
      const monthlyTotal = roundMoney(Number(monthTotalRows[0]?.monthly_total ?? order.orderTotal));

      if (monthlyTotal >= threshold) {
        // Fire sales.threshold_reached at most once per (org_id, month, threshold).
        const alreadySentSql = `SELECT event_id
           FROM public.event_outbox
           WHERE org_id = $1
             AND event_type = 'sales.threshold_reached'
             AND payload_json->>'month' = $2
             AND (payload_json->>'threshold')::numeric = $3
           LIMIT 1`;
        assertQueryIncludesOrgFilter(alreadySentSql, "createOrderWithOutbox.checkThresholdSent");
        const existingThresh = await runSql(alreadySentSql, [tenantCtx.orgId, month, threshold]);

        if (existingThresh.length === 0) {
          const threshEventId = `evt_${crypto.randomUUID().replace(/-/g, "").slice(0, 18)}`;
          const threshPayload: SalesThresholdReachedPayload = {
            eventId: threshEventId,
            eventType: "sales.threshold_reached",
            orgId: tenantCtx.orgId,
            month,
            monthlyTotal,
            threshold,
            currency,
            triggeringOrderId: order.orderId,
            occurredAt,
          };

          const insThreshSql = `INSERT INTO public.event_outbox (
               org_id, event_id, event_type, payload_json, started_by_user_id, status
             ) VALUES ($1, $2, 'sales.threshold_reached', $3::jsonb, $4, 'pending')
             RETURNING org_id, event_id, seq, event_type, payload_json, started_by_user_id,
                       status, delivery_attempts, last_error, delivered_at, created_at`;
          assertQueryIncludesOrgFilter(insThreshSql, "createOrderWithOutbox.insertThresholdEvent");
          const threshRows = await runSql(insThreshSql, [
            tenantCtx.orgId,
            threshEventId,
            JSON.stringify(threshPayload),
            tenantCtx.userId,
          ]);
          if (threshRows.length > 0) {
            emitted.push(parseEventRow(threshRows[0]));
          }
        }
      }

      return { order, emittedEvents: emitted };
    },
    sqlRunnerOverride
  );

  const queuedCount = await dispatchOutboxEventsAfterCommit(
    env,
    tenantCtx,
    txResult.emittedEvents,
    sqlRunnerOverride
  );

  return {
    order: txResult.order,
    emittedEvents: txResult.emittedEvents,
    queuedCount,
  };
}

/**
 * Publishes already-committed outbox rows onto `EVENTS_QUEUE` after transaction commit.
 * If Queue sending fails after commit, rows stay `'pending'` in `public.event_outbox` so
 * a subsequent recovery pass can re-enqueue them without losing the event.
 */
export async function dispatchOutboxEventsAfterCommit(
  env: EventsRuntimeEnv,
  tenantCtx: Pick<TenantContext, "orgId" | "userId" | "tier">,
  events: OutboxEventRecord[],
  sqlRunnerOverride?: SqlRunner
): Promise<number> {
  if (events.length === 0) return 0;

  // Record last threshold sent in starter's UserState DO.
  if (env.USER_STATE) {
    for (const evt of events) {
      if (evt.eventType === "sales.threshold_reached") {
        const p = evt.payload as SalesThresholdReachedPayload;
        try {
          const { stub } = getUserStateStub(env.USER_STATE, tenantCtx);
          await stub.recordThresholdSent(p.month, p.threshold, p.monthlyTotal, evt.eventId);
        } catch {
          // Postgres outbox uniqueness already enforces once-per-month emission.
        }
      }
    }
  }

  if (!env.EVENTS_QUEUE) {
    return 0;
  }

  let queuedCount = 0;
  for (const evt of events) {
    try {
      await env.EVENTS_QUEUE.send({
        kind: "event_outbox_dispatch",
        eventId: evt.eventId,
        envelope: createTenantEnvelope(tenantCtx, evt.eventId),
      });
      queuedCount++;
      await forTenant(
        env,
        tenantCtx,
        async (runSql) => {
          const markQueuedSql = `UPDATE public.event_outbox
             SET status = CASE WHEN status = 'pending' THEN 'queued' ELSE status END
             WHERE org_id = $1 AND event_id = $2`;
          assertQueryIncludesOrgFilter(markQueuedSql, "dispatchOutbox.markQueued");
          await runSql(markQueuedSql, [tenantCtx.orgId, evt.eventId]);
        },
        sqlRunnerOverride
      );
    } catch {
      // Leave status='pending' so recoverPendingOutboxEvents / polling recovers it safely.
    }
  }

  return queuedCount;
}

/**
 * Recovers any committed `status = 'pending'` outbox rows for a company (e.g. after a
 * transient Queue error post-commit) by pushing them onto `EVENTS_QUEUE`.
 */
export async function recoverPendingOutboxEvents(
  env: EventsRuntimeEnv,
  tenantCtx: Pick<TenantContext, "orgId" | "userId" | "tier">,
  sqlRunnerOverride?: SqlRunner
): Promise<number> {
  if (!env.EVENTS_QUEUE) return 0;
  const pending = await forTenant(
    env,
    tenantCtx,
    async (runSql) => {
      const sql = `SELECT org_id, event_id, seq, event_type, payload_json, started_by_user_id,
                          status, delivery_attempts, last_error, delivered_at, created_at
                   FROM public.event_outbox
                   WHERE org_id = $1 AND status = 'pending'
                   ORDER BY seq ASC
                   LIMIT 25`;
      assertQueryIncludesOrgFilter(sql, "recoverPendingOutboxEvents");
      const rows = await runSql(sql, [tenantCtx.orgId]);
      return rows.map(parseEventRow);
    },
    sqlRunnerOverride
  );
  return dispatchOutboxEventsAfterCommit(env, tenantCtx, pending, sqlRunnerOverride);
}

/**
 * Queue consumer that validates the `TenantEnvelope` against live D1 membership, reads the
 * event row under Forced RLS, fans out only to active subscribers inside the same company,
 * deduplicates `(eventId, subscriptionId)`, and delivers verified HTTPS webhooks (`redirect: "manual"`).
 */
export async function processEventOutboxMessage(
  env: EventsRuntimeEnv,
  message: EventOutboxQueueMessage,
  sqlRunnerOverride?: SqlRunner
): Promise<{
  outcome: "delivered" | "refused" | "skipped";
  deliveredCount: number;
  deduplicatedCount: number;
}> {
  const { eventId, envelope } = message;
  if (!eventId || !envelope?.orgId || !envelope?.userId) {
    return { outcome: "refused", deliveredCount: 0, deduplicatedCount: 0 };
  }

  let tier = await resolveOrgTierFromD1({ DB: env.DB as D1Database }, envelope.orgId);
  if (env.DB) {
    const liveAuth = await resolveTenantContext(env as AuthEnv, envelope.userId, envelope.orgId);
    if ("error" in liveAuth) {
      return { outcome: "refused", deliveredCount: 0, deduplicatedCount: 0 };
    }
    tier = liveAuth.tier;
  }

  let outboxRow: OutboxEventRecord | null = null;
  let subscriberUsers: string[] = [];

  await forTenant(
    env,
    { orgId: envelope.orgId, tier },
    async (runSql) => {
      const evtSql = `SELECT org_id, event_id, seq, event_type, payload_json, started_by_user_id,
                             status, delivery_attempts, last_error, delivered_at, created_at
                      FROM public.event_outbox
                      WHERE org_id = $1 AND event_id = $2
                      LIMIT 1`;
      assertQueryIncludesOrgFilter(evtSql, "processEventOutbox.selectEvent");
      const rows = await runSql(evtSql, [envelope.orgId, eventId]);
      if (rows.length > 0) {
        outboxRow = parseEventRow(rows[0]);
      }

      const subsSql = `SELECT user_id
                       FROM public.event_subscribers
                       WHERE org_id = $1`;
      assertQueryIncludesOrgFilter(subsSql, "processEventOutbox.listSubscribers");
      const subRows = await runSql(subsSql, [envelope.orgId]);
      subscriberUsers = subRows.map((r) => String(r.user_id));
    },
    sqlRunnerOverride
  );

  if (!outboxRow) {
    return { outcome: "skipped", deliveredCount: 0, deduplicatedCount: 0 };
  }
  const eventRecord = outboxRow as OutboxEventRecord;

  let deliveredCount = 0;
  let deduplicatedCount = 0;

  for (const subscriberUserId of subscriberUsers) {
    // Runtime authority re-check in D1 per subscriber: removed users never receive company events.
    if (env.DB) {
      const subAuth = await resolveTenantContext(env as AuthEnv, subscriberUserId, envelope.orgId);
      if ("error" in subAuth) {
        await forTenant(
          env,
          { orgId: envelope.orgId, tier },
          async (runSql) => {
            const purgeSql = `DELETE FROM public.event_subscribers WHERE org_id = $1 AND user_id = $2`;
            assertQueryIncludesOrgFilter(purgeSql, "processEventOutbox.purgeRemovedSubscriber");
            await runSql(purgeSql, [envelope.orgId, subscriberUserId]);
          },
          sqlRunnerOverride
        );
        continue;
      }
    }

    if (!env.USER_STATE) continue;
    const { stub } = getUserStateStub(env.USER_STATE, {
      orgId: envelope.orgId,
      userId: subscriberUserId,
    });
    const activeSubs = await stub.listEventSubscriptions();
    const matchingSubs = activeSubs.filter(
      (s) => s.orgId === envelope.orgId && s.eventTypes.includes(eventRecord.eventType)
    );

    for (const sub of matchingSubs) {
      const dedupKey = `${eventRecord.eventId}:${sub.subscriptionId}`;
      const doAlreadyDelivered = await stub.hasProcessedEvent(dedupKey);
      if (doAlreadyDelivered) {
        deduplicatedCount++;
        continue;
      }

      let dbAlreadyDelivered = false;
      await forTenant(
        env,
        { orgId: envelope.orgId, tier },
        async (runSql) => {
          const checkDelivSql = `SELECT status
             FROM public.event_deliveries
             WHERE org_id = $1 AND event_id = $2 AND subscription_id = $3
             LIMIT 1`;
          assertQueryIncludesOrgFilter(checkDelivSql, "processEventOutbox.checkDeliveryStatus");
          const existingRows = await runSql(checkDelivSql, [
            envelope.orgId,
            eventRecord.eventId,
            sub.subscriptionId,
          ]);
          dbAlreadyDelivered = existingRows.length > 0 && String(existingRows[0].status) === "delivered";
        },
        sqlRunnerOverride
      );

      if (dbAlreadyDelivered) {
        await stub.markEventProcessed(dedupKey);
        deduplicatedCount++;
        continue;
      }

      let deliveredHttpStatus: number | null = null;
      if (sub.deliveryMode === "webhook" && sub.webhookUrl) {
        const body = JSON.stringify({
          spec: EVENTS_EXTENSION_ID,
          eventId: eventRecord.eventId,
          seq: eventRecord.seq,
          eventType: eventRecord.eventType,
          subscriptionId: sub.subscriptionId,
          payload: eventRecord.payload,
        });
        const timestamp = String(Math.floor(Date.now() / 1000));
        const sig = await signWebhookPayload(env.BETTER_AUTH_SECRET ?? "", timestamp, body);

        try {
          const res = await safePublicHttpsFetch(sub.webhookUrl, "Webhook URL", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Stockroom-Event-Id": eventRecord.eventId,
              "X-Stockroom-Event-Type": eventRecord.eventType,
              "X-Stockroom-Timestamp": timestamp,
              "X-Stockroom-Signature": `sha256=${sig}`,
            },
            body,
            signal: AbortSignal.timeout(5000),
          });
          if (!res.ok) {
            throw new Error(`Webhook returned HTTP ${res.status}`);
          }
          deliveredHttpStatus = res.status;
        } catch (err) {
          const reason = err instanceof Error ? err.message : "Webhook delivery error";
          await forTenant(
            env,
            { orgId: envelope.orgId, tier },
            async (runSql) => {
              const failDelivSql = `INSERT INTO public.event_deliveries (
                   org_id, event_id, subscription_id, user_id, delivery_mode, status, http_status, error_reason
                 ) VALUES ($1, $2, $3, $4, $5, 'failed', NULL, $6)
                 ON CONFLICT (org_id, event_id, subscription_id) DO UPDATE
                   SET status = 'failed',
                       http_status = NULL,
                       error_reason = EXCLUDED.error_reason,
                       delivered_at = NOW()
                   WHERE public.event_deliveries.status <> 'delivered'`;
              assertQueryIncludesOrgFilter(failDelivSql, "processEventOutbox.markDeliveryFailed");
              await runSql(failDelivSql, [
                envelope.orgId,
                eventRecord.eventId,
                sub.subscriptionId,
                subscriberUserId,
                sub.deliveryMode,
                reason,
              ]);

              const attemptSql = `UPDATE public.event_outbox
                 SET delivery_attempts = delivery_attempts + 1,
                     last_error = $3
                 WHERE org_id = $1 AND event_id = $2`;
              assertQueryIncludesOrgFilter(attemptSql, "processEventOutbox.bumpAttempts");
              await runSql(attemptSql, [envelope.orgId, eventRecord.eventId, reason]);
            },
            sqlRunnerOverride
          );
          throw err;
        }
      }

      // Record completion ONLY after external delivery succeeded so failed attempts retry cleanly.
      let newlyRecorded = false;
      await forTenant(
        env,
        { orgId: envelope.orgId, tier },
        async (runSql) => {
          const insDelivSql = `INSERT INTO public.event_deliveries (
               org_id, event_id, subscription_id, user_id, delivery_mode, status, http_status, error_reason
             ) VALUES ($1, $2, $3, $4, $5, 'delivered', $6, NULL)
             ON CONFLICT (org_id, event_id, subscription_id) DO UPDATE
               SET status = 'delivered',
                   http_status = EXCLUDED.http_status,
                   error_reason = NULL,
                   delivered_at = NOW()
               WHERE public.event_deliveries.status <> 'delivered'
             RETURNING event_id`;
          assertQueryIncludesOrgFilter(insDelivSql, "processEventOutbox.recordDelivered");
          const inserted = await runSql(insDelivSql, [
            envelope.orgId,
            eventRecord.eventId,
            sub.subscriptionId,
            subscriberUserId,
            sub.deliveryMode,
            deliveredHttpStatus,
          ]);
          newlyRecorded = inserted.length > 0;
        },
        sqlRunnerOverride
      );

      await stub.markEventProcessed(dedupKey);
      if (newlyRecorded) {
        deliveredCount++;
      } else {
        deduplicatedCount++;
      }
    }
  }

  await forTenant(
    env,
    { orgId: envelope.orgId, tier },
    async (runSql) => {
      const doneSql = `UPDATE public.event_outbox
         SET status = 'delivered',
             delivery_attempts = delivery_attempts + 1,
             delivered_at = COALESCE(delivered_at, NOW())
         WHERE org_id = $1 AND event_id = $2`;
      assertQueryIncludesOrgFilter(doneSql, "processEventOutbox.markDelivered");
      await runSql(doneSql, [envelope.orgId, eventRecord.eventId]);
    },
    sqlRunnerOverride
  );

  return { outcome: "delivered", deliveredCount, deduplicatedCount };
}

export async function handleEventOutboxBatch(
  batch: MessageBatch<EventOutboxQueueMessage>,
  env: EventsRuntimeEnv,
  sqlRunnerOverride?: SqlRunner
): Promise<void> {
  for (const msg of batch.messages) {
    try {
      await traceSpan(
        "queue.event_outbox",
        {
          "tenant.org_id": msg.body?.envelope?.orgId ?? "unknown",
          "event.id": msg.body?.eventId ?? "unknown",
        },
        () => processEventOutboxMessage(env, msg.body, sqlRunnerOverride)
      );
      msg.ack();
    } catch {
      msg.retry();
    }
  }
}

export async function handleEventOutboxDlqBatch(
  batch: MessageBatch<EventOutboxQueueMessage>,
  env: EventsRuntimeEnv,
  sqlRunnerOverride?: SqlRunner
): Promise<void> {
  for (const msg of batch.messages) {
    try {
      const { eventId, envelope } = msg.body;
      if (eventId && envelope?.orgId) {
        const tier = await resolveOrgTierFromD1({ DB: env.DB as D1Database }, envelope.orgId);
        await forTenant(
          env,
          { orgId: envelope.orgId, tier },
          async (runSql) => {
            const sql = `UPDATE public.event_outbox
               SET status = 'dlq',
                   last_error = COALESCE(last_error, 'Moved to events dead-letter queue after retries.')
               WHERE org_id = $1 AND event_id = $2`;
            assertQueryIncludesOrgFilter(sql, "handleEventDlq.markDlq");
            await runSql(sql, [envelope.orgId, eventId]);
          },
          sqlRunnerOverride
        );
      }
      msg.ack();
    } catch {
      msg.retry();
    }
  }
}

/**
 * Registers or updates a subscription for the signed-in user inside their `UserState` DO
 * and records their `(orgId, userId)` entry in `public.event_subscribers` under Forced RLS.
 */
export async function subscribeUserToEvents(
  ctx: EventsExtensionContext,
  input: {
    subscriptionId?: string;
    eventTypes: SupportedEventType[];
    deliveryMode: EventDeliveryMode;
    webhookUrl?: string;
    ttlMs?: number;
  }
): Promise<EventSubscriptionRecord> {
  let normalizedWebhookUrl: string | undefined;
  if (input.deliveryMode === "webhook") {
    if (!input.webhookUrl) {
      throw new Error("webhookUrl is required when deliveryMode is 'webhook'.");
    }
    normalizedWebhookUrl = assertPublicHttpsUrl(input.webhookUrl, "Webhook URL").href;
  } else if (input.webhookUrl) {
    throw new Error("webhookUrl is only valid when deliveryMode is 'webhook'.");
  }

  const { stub } = getUserStateStub(ctx.env.USER_STATE, ctx.tenantCtx);
  const sub = await stub.upsertEventSubscription({
    subscriptionId: input.subscriptionId,
    orgId: ctx.tenantCtx.orgId,
    userId: ctx.tenantCtx.userId,
    eventTypes: input.eventTypes,
    deliveryMode: input.deliveryMode,
    webhookUrl: normalizedWebhookUrl,
    ttlMs: input.ttlMs ?? EVENT_SUBSCRIPTION_DEFAULT_TTL_MS,
  });

  const allActive = await stub.listEventSubscriptions();
  const activeTypes = Array.from(new Set(allActive.flatMap((s) => s.eventTypes)));

  await forTenant(
    ctx.env,
    ctx.tenantCtx,
    async (runSql) => {
      const sql = `INSERT INTO public.event_subscribers (org_id, user_id, event_types, updated_at)
         VALUES ($1, $2, $3::jsonb, NOW())
         ON CONFLICT (org_id, user_id) DO UPDATE
           SET event_types = EXCLUDED.event_types,
               updated_at = NOW()`;
      assertQueryIncludesOrgFilter(sql, "subscribeUserToEvents.upsertSubscriber");
      await runSql(sql, [ctx.tenantCtx.orgId, ctx.tenantCtx.userId, JSON.stringify(activeTypes)]);
    },
    ctx.sqlRunnerOverride
  );

  return sub;
}

export async function unsubscribeUserFromEvent(
  ctx: EventsExtensionContext,
  subscriptionId: string
): Promise<{ removed: boolean; remainingSubscriptions: number }> {
  const { stub } = getUserStateStub(ctx.env.USER_STATE, ctx.tenantCtx);
  const res = await stub.removeEventSubscription(subscriptionId);
  const activeTypes = Array.from(new Set(res.remaining.flatMap((s) => s.eventTypes)));

  await forTenant(
    ctx.env,
    ctx.tenantCtx,
    async (runSql) => {
      if (activeTypes.length === 0) {
        const delSql = `DELETE FROM public.event_subscribers WHERE org_id = $1 AND user_id = $2`;
        assertQueryIncludesOrgFilter(delSql, "unsubscribeUser.deleteSubscriber");
        await runSql(delSql, [ctx.tenantCtx.orgId, ctx.tenantCtx.userId]);
      } else {
        const updSql = `UPDATE public.event_subscribers
           SET event_types = $3::jsonb, updated_at = NOW()
           WHERE org_id = $1 AND user_id = $2`;
        assertQueryIncludesOrgFilter(updSql, "unsubscribeUser.updateSubscriber");
        await runSql(updSql, [ctx.tenantCtx.orgId, ctx.tenantCtx.userId, JSON.stringify(activeTypes)]);
      }
    },
    ctx.sqlRunnerOverride
  );

  return { removed: res.removed, remainingSubscriptions: res.remaining.length };
}

export function buildSuggestedFollowUps(events: OutboxEventRecord[]): EventSuggestedFollowUp[] {
  const suggestions: EventSuggestedFollowUp[] = [];
  const thresholdEvent = events.find((e) => e.eventType === "sales.threshold_reached");
  if (thresholdEvent) {
    const p = thresholdEvent.payload as SalesThresholdReachedPayload;
    const year = Number(p.month.slice(0, 4)) || new Date().getUTCFullYear();
    suggestions.push({
      tool: "generate_sales_report",
      arguments: { year, spanMonths: 12 },
      widgetUri: "ui://stockroom/task-status.html",
      reason: `Monthly sales crossed threshold (${p.monthlyTotal.toFixed(2)} >= ${p.threshold.toFixed(2)}); launch a background sales report task and open TaskStatus.`,
    });
  }

  const orderEvent = events.find((e) => e.eventType === "order.created");
  if (orderEvent) {
    suggestions.push({
      tool: "list_orders",
      arguments: { limit: 10 },
      widgetUri: "ui://stockroom/orders-table.html",
      reason: `Order ${(orderEvent.payload as OrderCreatedPayload).orderId} was created; open the OrdersTable widget to inspect recent orders.`,
    });
  }

  return suggestions;
}

/**
 * Looks up a single outbox event strictly inside `orgId`.
 */
export async function getOutboxEventForOrg(
  runSql: SqlRunner,
  orgId: string,
  eventId: string
): Promise<OutboxEventRecord | null> {
  const sql = `SELECT org_id, event_id, seq, event_type, payload_json, started_by_user_id,
                      status, delivery_attempts, last_error, delivered_at, created_at
               FROM public.event_outbox
               WHERE org_id = $1 AND event_id = $2
               LIMIT 1`;
  assertQueryIncludesOrgFilter(sql, "getOutboxEventForOrg");
  const rows = await runSql(sql, [orgId, eventId]);
  return rows.length > 0 ? parseEventRow(rows[0]) : null;
}

/**
 * Polls `public.event_outbox` strictly inside `orgId` after an optional monotonic cursor.
 * Used by both `events/poll`, `GET /events/stream`, and the `list_recent_events` fallback tool.
 */
export async function queryCompanyEvents(
  ctx: EventsExtensionContext,
  opts: {
    afterCursor?: number;
    eventTypes?: SupportedEventType[];
    limit?: number;
  } = {}
): Promise<{
  events: OutboxEventRecord[];
  nextCursor: string;
  hasMore: boolean;
  truncated: boolean;
  suggestedFollowUps: EventSuggestedFollowUp[];
}> {
  await recoverPendingOutboxEvents(ctx.env, ctx.tenantCtx, ctx.sqlRunnerOverride);

  const afterSeq = Math.max(0, Math.trunc(opts.afterCursor ?? 0));
  const limit = Math.max(1, Math.min(50, Math.trunc(opts.limit ?? 20)));
  const filterTypes = opts.eventTypes && opts.eventTypes.length > 0 ? opts.eventTypes : null;

  const result = await forTenant(
    ctx.env,
    ctx.tenantCtx,
    async (runSql) => {
      const params: unknown[] = [ctx.tenantCtx.orgId];
      let whereClause = "org_id = $1";
      if (afterSeq > 0) {
        params.push(afterSeq);
        whereClause += ` AND seq > $${params.length}`;
      }
      if (filterTypes) {
        params.push(filterTypes);
        whereClause += ` AND event_type = ANY($${params.length}::text[])`;
      }
      params.push(limit + 1);
      const orderClause = afterSeq > 0 ? "ORDER BY seq ASC" : "ORDER BY seq DESC";
      const sql = `SELECT org_id, event_id, seq, event_type, payload_json, started_by_user_id,
                          status, delivery_attempts, last_error, delivered_at, created_at
                   FROM public.event_outbox
                   WHERE ${whereClause}
                   ${orderClause}
                   LIMIT $${params.length}`;

      assertQueryIncludesOrgFilter(sql, "queryCompanyEvents");
      const rawRows = await runSql(sql, params);

      const hasMore = rawRows.length > limit;
      const sliced = rawRows.slice(0, limit).map(parseEventRow);
      if (afterSeq === 0) {
        sliced.reverse();
      }
      return { events: sliced, hasMore };
    },
    ctx.sqlRunnerOverride
  );

  const maxSeq =
    result.events.length > 0
      ? result.events[result.events.length - 1].seq
      : afterSeq;

  return {
    events: result.events,
    nextCursor: String(maxSeq),
    hasMore: result.hasMore,
    truncated: false,
    suggestedFollowUps: buildSuggestedFollowUps(result.events),
  };
}

const EventsListParamsSchema = z.object({}).optional();

const EventsSubscribeParamsSchema = z.object({
  eventTypes: z.array(EVENT_TYPE_ZOD).min(1).max(2),
  deliveryMode: DELIVERY_MODE_ZOD.default("poll"),
  webhookUrl: z.string().max(500).optional(),
  ttlMs: z.number().int().min(60_000).max(7 * 86_400_000).optional(),
});

const EventsUnsubscribeParamsSchema = z.object({
  subscriptionId: z.string().min(4).max(100),
});

const EventsPollParamsSchema = z.object({
  subscriptionId: z.string().min(4).max(100).optional(),
  cursor: z.union([z.string(), z.number()]).optional(),
  limit: z.number().int().min(1).max(50).optional(),
});

const EventsStreamParamsSchema = z.object({
  subscriptionId: z.string().min(4).max(100).optional(),
  cursor: z.union([z.string(), z.number()]).optional(),
  eventTypes: z.array(EVENT_TYPE_ZOD).min(1).max(2).optional(),
});

function parseCursor(raw?: string | number): number {
  if (raw === undefined || raw === null || raw === "") return 0;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : 0;
}

/**
 * Attaches `io.modelcontextprotocol/events` capability handlers (`events/list`,
 * `events/subscribe`, `events/unsubscribe`, `events/poll`, `events/stream`)
 * backed by Postgres outbox + Cloudflare Queues + `UserState` Durable Object.
 */
export function attachStockroomEventsExtension(
  mcp: McpServer,
  getContext: () => EventsExtensionContext
): void {
  const server = mcp.server;
  const methods = [
    "events/list",
    "events/subscribe",
    "events/unsubscribe",
    "events/poll",
    "events/stream",
  ] as const;
  for (const m of methods) {
    server.assertCanSetRequestHandler(m);
  }

  server.setRequestHandler("events/list", { params: EventsListParamsSchema }, async () => {
    return {
      events: EVENT_CATALOG_DEFINITIONS,
    };
  });

  server.setRequestHandler(
    "events/subscribe",
    { params: EventsSubscribeParamsSchema },
    async (params) => {
      const ctx = getContext();
      const sub = await subscribeUserToEvents(ctx, params);
      return {
        subscriptionId: sub.subscriptionId,
        orgId: sub.orgId,
        eventTypes: sub.eventTypes,
        deliveryMode: sub.deliveryMode,
        ...(sub.webhookUrl ? { webhookUrl: sub.webhookUrl } : {}),
        pollIntervalMs: EVENT_POLL_INTERVAL_MS,
        streamEndpoint: "/events/stream",
        expiresAt: sub.expiresAt,
      };
    }
  );

  server.setRequestHandler(
    "events/unsubscribe",
    { params: EventsUnsubscribeParamsSchema },
    async (params) => {
      const ctx = getContext();
      return unsubscribeUserFromEvent(ctx, params.subscriptionId);
    }
  );

  server.setRequestHandler(
    "events/poll",
    { params: EventsPollParamsSchema },
    async (params) => {
      const ctx = getContext();
      let filterTypes: SupportedEventType[] | undefined;

      if (params.subscriptionId && ctx.env.USER_STATE) {
        const { stub } = getUserStateStub(ctx.env.USER_STATE, ctx.tenantCtx);
        const subs = await stub.listEventSubscriptions();
        const found = subs.find(
          (s) => s.subscriptionId === params.subscriptionId && s.orgId === ctx.tenantCtx.orgId
        );
        if (!found) {
          throw new Error(`Subscription '${params.subscriptionId}' was not found.`);
        }
        filterTypes = found.eventTypes;
      }

      const polled = await queryCompanyEvents(ctx, {
        afterCursor: parseCursor(params.cursor),
        eventTypes: filterTypes,
        limit: params.limit,
      });

      return {
        events: polled.events.map((e) => ({
          eventId: e.eventId,
          cursor: String(e.seq),
          eventType: e.eventType,
          payload: e.payload,
          occurredAt: e.createdAt,
          status: e.status,
        })),
        nextCursor: polled.nextCursor,
        hasMore: polled.hasMore,
        truncated: polled.truncated,
        pollIntervalMs: EVENT_POLL_INTERVAL_MS,
        suggestedFollowUps: polled.suggestedFollowUps,
      };
    }
  );

  server.setRequestHandler(
    "events/stream",
    { params: EventsStreamParamsSchema },
    async (params) => {
      const ctx = getContext();
      const polled = await queryCompanyEvents(ctx, {
        afterCursor: parseCursor(params.cursor),
        eventTypes: params.eventTypes,
        limit: 20,
      });
      return {
        mode: "push" as const,
        streamEndpoint: `/events/stream?cursor=${polled.nextCursor}`,
        cursor: polled.nextCursor,
        events: polled.events.map((e) => ({
          eventId: e.eventId,
          cursor: String(e.seq),
          eventType: e.eventType,
          payload: e.payload,
        })),
      };
    }
  );

  server.registerCapabilities({
    extensions: {
      [EVENTS_EXTENSION_ID]: {
        list: true,
        subscribe: true,
        unsubscribe: true,
        poll: true,
        stream: true,
        deliveryModes: [...EVENT_DELIVERY_MODES],
      },
    },
  });
}
