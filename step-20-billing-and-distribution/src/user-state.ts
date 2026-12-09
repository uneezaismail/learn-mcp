import { DurableObject } from "cloudflare:workers";
import { tenantObjectName, type TenantContext } from "./tenant";

export const WRITE_RATE_LIMIT_MAX = 20;
export const READ_RATE_LIMIT_MAX = 120;
export const WRITE_RATE_LIMIT_WINDOW_MS = 60_000;
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;

export interface DraftLineItem {
  productId: string;
  productName: string;
  quantity: number;
  unitPrice: number;
  lineTotal: number;
}

export interface DraftOrderState {
  draftId: string;
  customerId: string;
  customerName: string;
  orderDate?: string;
  items: DraftLineItem[];
  totalAmount: number;
  updatedAt: string;
  expiresAt: number;
}

export interface WriteRateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  retryAfterSeconds: number;
  retryAt: string;
}

export interface AddToDraftPayload {
  customerId: string;
  customerName: string;
  orderDate?: string;
  items: Array<{
    productId: string;
    productName: string;
    quantity: number;
    unitPrice: number;
  }>;
}

const KEY_DRAFT = "draft:order";
const KEY_WRITE_TIMESTAMPS = "rateLimit:writes";
const KEY_READ_TIMESTAMPS = "rateLimit:reads";
const KEY_EVENT_SUBSCRIPTIONS = "events:subscriptions";
const KEY_EVENT_THRESHOLDS = "events:thresholds";
const KEY_PROCESSED_EVENTS = "events:processed";
const KEY_CONSUMED_NONCES = "security:consumed_nonces";

export type SupportedEventType = "order.created" | "sales.threshold_reached";
export type EventDeliveryMode = "poll" | "push" | "webhook";

export interface EventSubscriptionRecord {
  subscriptionId: string;
  orgId: string;
  userId: string;
  eventTypes: SupportedEventType[];
  deliveryMode: EventDeliveryMode;
  webhookUrl?: string;
  createdAt: string;
  expiresAt: number;
}

export interface ThresholdSentRecord {
  month: string;
  threshold: number;
  monthlyTotal: number;
  eventId: string;
  sentAt: string;
}

export type BillingUsageMetric = "tool_calls" | "reports" | "imports";

export interface MonthlyBillingUsage {
  toolCalls: number;
  reports: number;
  imports: number;
}

export interface MonthlyBillingLimits {
  toolCalls: number;
  reports: number;
  imports: number;
}

export interface ConsumeQuotaResult {
  allowed: boolean;
  exceededMetric?: BillingUsageMetric;
  month: string;
  usage: MonthlyBillingUsage;
  limits: MonthlyBillingLimits;
  resetsAt: string;
}

function getUtcMonthWindow(nowMs: number): { month: string; resetsAt: string } {
  const d = new Date(nowMs);
  const year = d.getUTCFullYear();
  const monthIdx = d.getUTCMonth();
  const month = `${year}-${String(monthIdx + 1).padStart(2, "0")}`;
  const resetsAt = new Date(Date.UTC(year, monthIdx + 1, 1, 0, 0, 0)).toISOString();
  return { month, resetsAt };
}

/**
 * Per-user strongly consistent Durable Object storing:
 * 1) an active draft order (auto-expired after 24h of inactivity via alarm), and
 * 2) an exact sliding-window write-tool rate limiter (20 calls / 60s).
 *
 * Named exclusively from verified `(orgId, userId)` via `tenantObjectName(ctx, "user")`.
 */
export class UserState extends DurableObject {
  async getObjectInfo(): Promise<{ id: string; alarmAt: number | null }> {
    const alarmAt = await this.ctx.storage.getAlarm();
    return { id: this.ctx.id.toString(), alarmAt };
  }

  private async consumeSlidingWindowLimit(
    storageKey: string,
    maxCalls: number,
    windowMs: number,
    now: number
  ): Promise<WriteRateLimitResult> {
    return this.ctx.storage.transaction(async (txn) => {
      const existing = (await txn.get<number[]>(storageKey)) ?? [];
      const cutoff = now - windowMs;
      const active = existing.filter((ts) => ts > cutoff);

      if (active.length >= maxCalls) {
        const oldest = active[0];
        const retryAtMs = oldest + windowMs;
        const retryAfterSeconds = Math.max(1, Math.ceil((retryAtMs - now) / 1000));
        await txn.put(storageKey, active);
        return {
          allowed: false,
          limit: maxCalls,
          remaining: 0,
          retryAfterSeconds,
          retryAt: new Date(retryAtMs).toISOString(),
        };
      }

      active.push(now);
      await txn.put(storageKey, active);
      return {
        allowed: true,
        limit: maxCalls,
        remaining: Math.max(0, maxCalls - active.length),
        retryAfterSeconds: 0,
        retryAt: new Date(now).toISOString(),
      };
    });
  }

  /**
   * Atomically checks and records a write-tool call inside the DO storage transaction.
   * Uses a sliding 60-second window so parallel calls serialize cleanly inside one object.
   */
  async consumeWriteRateLimit(
    maxCalls = WRITE_RATE_LIMIT_MAX,
    windowMs = WRITE_RATE_LIMIT_WINDOW_MS,
    now = Date.now()
  ): Promise<WriteRateLimitResult> {
    return this.consumeSlidingWindowLimit(KEY_WRITE_TIMESTAMPS, maxCalls, windowMs, now);
  }

  /**
   * Atomically checks and records a read/query tool call (`120 calls / 60s`) inside the DO.
   */
  async consumeReadRateLimit(
    maxCalls = READ_RATE_LIMIT_MAX,
    windowMs = WRITE_RATE_LIMIT_WINDOW_MS,
    now = Date.now()
  ): Promise<WriteRateLimitResult> {
    return this.consumeSlidingWindowLimit(KEY_READ_TIMESTAMPS, maxCalls, windowMs, now);
  }

  async viewDraft(): Promise<DraftOrderState | null> {
    const draft = await this.ctx.storage.get<DraftOrderState>(KEY_DRAFT);
    if (!draft) return null;
    if (Date.now() >= draft.expiresAt) {
      await this.ctx.storage.delete(KEY_DRAFT);
      await this.ctx.storage.deleteAlarm();
      return null;
    }
    return draft;
  }

  async addToDraft(payload: AddToDraftPayload, now = Date.now()): Promise<DraftOrderState> {
    const existing = await this.ctx.storage.get<DraftOrderState>(KEY_DRAFT);
    const activeExisting = existing && now < existing.expiresAt ? existing : null;

    const mergedMap = new Map<string, DraftLineItem>();
    if (activeExisting && activeExisting.customerId === payload.customerId) {
      for (const item of activeExisting.items) {
        mergedMap.set(item.productId, { ...item });
      }
    }

    for (const incoming of payload.items) {
      const prev = mergedMap.get(incoming.productId);
      const quantity = (prev?.quantity ?? 0) + incoming.quantity;
      if (quantity > 10_000) {
        throw new Error(`Quantity for product '${incoming.productId}' cannot exceed 10,000.`);
      }
      const lineTotal = Math.round(quantity * incoming.unitPrice * 100) / 100;
      mergedMap.set(incoming.productId, {
        productId: incoming.productId,
        productName: incoming.productName,
        quantity,
        unitPrice: incoming.unitPrice,
        lineTotal,
      });
    }

    const items = Array.from(mergedMap.values());
    if (items.length > 50) {
      throw new Error("A draft order cannot exceed 50 distinct line items.");
    }
    const totalAmount =
      Math.round(items.reduce((sum, item) => sum + item.lineTotal, 0) * 100) / 100;
    const expiresAt = now + DRAFT_TTL_MS;

    const nextDraft: DraftOrderState = {
      draftId:
        activeExisting && activeExisting.customerId === payload.customerId
          ? activeExisting.draftId
          : crypto.randomUUID(),
      customerId: payload.customerId,
      customerName: payload.customerName,
      orderDate: payload.orderDate ?? activeExisting?.orderDate,
      items,
      totalAmount,
      updatedAt: new Date(now).toISOString(),
      expiresAt,
    };

    await this.ctx.storage.put(KEY_DRAFT, nextDraft);
    await this.ctx.storage.setAlarm(expiresAt);
    return nextDraft;
  }

  async clearDraft(expectedDraftId?: string): Promise<{ cleared: boolean; draftId: string | null }> {
    const existing = await this.ctx.storage.get<DraftOrderState>(KEY_DRAFT);
    if (!existing) {
      await this.ctx.storage.deleteAlarm();
      return { cleared: false, draftId: null };
    }
    if (expectedDraftId && existing.draftId !== expectedDraftId) {
      return { cleared: false, draftId: existing.draftId };
    }
    await this.ctx.storage.delete(KEY_DRAFT);
    await this.ctx.storage.deleteAlarm();
    return { cleared: true, draftId: existing.draftId };
  }

  /**
   * Fires when a draft sits untouched for 24 hours. Cloudflare hibernates idle objects
   * automatically until this alarm timestamp triggers cleanup.
   */
  override async alarm(): Promise<void> {
    const now = Date.now();
    const draft = await this.ctx.storage.get<DraftOrderState>(KEY_DRAFT);
    if (draft && now >= draft.expiresAt) {
      await this.ctx.storage.delete(KEY_DRAFT);
    }

    for (const key of [KEY_WRITE_TIMESTAMPS, KEY_READ_TIMESTAMPS]) {
      const timestamps = await this.ctx.storage.get<number[]>(key);
      if (timestamps) {
        const fresh = timestamps.filter((ts) => ts > now - WRITE_RATE_LIMIT_WINDOW_MS);
        if (fresh.length === 0) {
          await this.ctx.storage.delete(key);
        } else if (fresh.length !== timestamps.length) {
          await this.ctx.storage.put(key, fresh);
        }
      }
    }
  }

  async upsertEventSubscription(
    input: {
      subscriptionId?: string;
      orgId: string;
      userId: string;
      eventTypes: SupportedEventType[];
      deliveryMode: EventDeliveryMode;
      webhookUrl?: string;
      ttlMs?: number;
    },
    now = Date.now()
  ): Promise<EventSubscriptionRecord> {
    return this.ctx.storage.transaction(async (txn) => {
      const existing = (await txn.get<EventSubscriptionRecord[]>(KEY_EVENT_SUBSCRIPTIONS)) ?? [];
      const active = existing.filter((s) => s.expiresAt > now);
      const subscriptionId = input.subscriptionId || `sub_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
      const record: EventSubscriptionRecord = {
        subscriptionId,
        orgId: input.orgId,
        userId: input.userId,
        eventTypes: Array.from(new Set(input.eventTypes)),
        deliveryMode: input.deliveryMode,
        ...(input.webhookUrl ? { webhookUrl: input.webhookUrl } : {}),
        createdAt: new Date(now).toISOString(),
        expiresAt: now + (input.ttlMs ?? DRAFT_TTL_MS),
      };
      const filtered = active.filter((s) => s.subscriptionId !== subscriptionId);
      filtered.push(record);
      await txn.put(KEY_EVENT_SUBSCRIPTIONS, filtered);
      return record;
    });
  }

  async listEventSubscriptions(now = Date.now()): Promise<EventSubscriptionRecord[]> {
    const existing = (await this.ctx.storage.get<EventSubscriptionRecord[]>(KEY_EVENT_SUBSCRIPTIONS)) ?? [];
    const active = existing.filter((s) => s.expiresAt > now);
    if (active.length !== existing.length) {
      await this.ctx.storage.put(KEY_EVENT_SUBSCRIPTIONS, active);
    }
    return active;
  }

  async removeEventSubscription(
    subscriptionId: string,
    now = Date.now()
  ): Promise<{ removed: boolean; remaining: EventSubscriptionRecord[] }> {
    return this.ctx.storage.transaction(async (txn) => {
      const existing = (await txn.get<EventSubscriptionRecord[]>(KEY_EVENT_SUBSCRIPTIONS)) ?? [];
      const active = existing.filter((s) => s.expiresAt > now);
      const remaining = active.filter((s) => s.subscriptionId !== subscriptionId);
      const removed = remaining.length < active.length;
      await txn.put(KEY_EVENT_SUBSCRIPTIONS, remaining);
      return { removed, remaining };
    });
  }

  async getThresholdSent(month: string): Promise<ThresholdSentRecord | null> {
    const map = (await this.ctx.storage.get<Record<string, ThresholdSentRecord>>(KEY_EVENT_THRESHOLDS)) ?? {};
    return map[month] ?? null;
  }

  async recordThresholdSent(
    month: string,
    threshold: number,
    monthlyTotal: number,
    eventId: string,
    now = Date.now()
  ): Promise<ThresholdSentRecord> {
    return this.ctx.storage.transaction(async (txn) => {
      const map = (await txn.get<Record<string, ThresholdSentRecord>>(KEY_EVENT_THRESHOLDS)) ?? {};
      const entry: ThresholdSentRecord = {
        month,
        threshold,
        monthlyTotal,
        eventId,
        sentAt: new Date(now).toISOString(),
      };
      map[month] = entry;
      await txn.put(KEY_EVENT_THRESHOLDS, map);
      return entry;
    });
  }

  async hasProcessedEvent(dedupKey: string): Promise<boolean> {
    const map = (await this.ctx.storage.get<Record<string, number>>(KEY_PROCESSED_EVENTS)) ?? {};
    return map[dedupKey] !== undefined;
  }

  /**
   * Records a successfully delivered `(eventId, subscriptionId)` pair so duplicate Queue
   * deliveries or repeated webhooks are skipped idempotently.
   */
  async markEventProcessed(dedupKey: string, now = Date.now()): Promise<{ alreadyProcessed: boolean }> {
    return this.ctx.storage.transaction(async (txn) => {
      const map = (await txn.get<Record<string, number>>(KEY_PROCESSED_EVENTS)) ?? {};
      if (map[dedupKey] !== undefined) {
        return { alreadyProcessed: true };
      }
      // Prune entries older than 7 days and keep at most 500 keys.
      const cutoff = now - 7 * 24 * 60 * 60 * 1000;
      const prunedEntries = Object.entries(map)
        .filter(([, ts]) => ts > cutoff)
        .slice(-499);
      const nextMap: Record<string, number> = Object.fromEntries(prunedEntries);
      nextMap[dedupKey] = now;
      await txn.put(KEY_PROCESSED_EVENTS, nextMap);
      return { alreadyProcessed: false };
    });
  }

  /**
   * Atomically checks and increments a company's monthly quota inside the company's
   * single-threaded Durable Object (`org:<orgId>`), preventing concurrent calls from
   * overshooting the plan limit.
   */
  async consumeMonthlyQuota(
    limits: MonthlyBillingLimits,
    kind: "tool_call" | "report" | "import" = "tool_call",
    now = Date.now()
  ): Promise<ConsumeQuotaResult> {
    const { month, resetsAt } = getUtcMonthWindow(now);
    const key = `billing:usage:${month}`;
    return this.ctx.storage.transaction(async (txn) => {
      const current = (await txn.get<MonthlyBillingUsage>(key)) ?? {
        toolCalls: 0,
        reports: 0,
        imports: 0,
      };

      if (current.toolCalls + 1 > limits.toolCalls) {
        return {
          allowed: false,
          exceededMetric: "tool_calls",
          month,
          usage: current,
          limits,
          resetsAt,
        };
      }
      if (kind === "report" && current.reports + 1 > limits.reports) {
        return {
          allowed: false,
          exceededMetric: "reports",
          month,
          usage: current,
          limits,
          resetsAt,
        };
      }
      if (kind === "import" && current.imports + 1 > limits.imports) {
        return {
          allowed: false,
          exceededMetric: "imports",
          month,
          usage: current,
          limits,
          resetsAt,
        };
      }

      const next: MonthlyBillingUsage = {
        toolCalls: current.toolCalls + 1,
        reports: current.reports + (kind === "report" ? 1 : 0),
        imports: current.imports + (kind === "import" ? 1 : 0),
      };
      await txn.put(key, next);
      return {
        allowed: true,
        month,
        usage: next,
        limits,
        resetsAt,
      };
    });
  }

  async getMonthlyUsage(now = Date.now()): Promise<{
    month: string;
    usage: MonthlyBillingUsage;
    resetsAt: string;
  }> {
    const { month, resetsAt } = getUtcMonthWindow(now);
    const key = `billing:usage:${month}`;
    const usage = (await this.ctx.storage.get<MonthlyBillingUsage>(key)) ?? {
      toolCalls: 0,
      reports: 0,
      imports: 0,
    };
    return { month, usage, resetsAt };
  }

  async setMonthlyUsageForTest(
    usage: Partial<MonthlyBillingUsage>,
    now = Date.now()
  ): Promise<MonthlyBillingUsage> {
    const { month } = getUtcMonthWindow(now);
    const key = `billing:usage:${month}`;
    return this.ctx.storage.transaction(async (txn) => {
      const current = (await txn.get<MonthlyBillingUsage>(key)) ?? {
        toolCalls: 0,
        reports: 0,
        imports: 0,
      };
      const next: MonthlyBillingUsage = {
        toolCalls: usage.toolCalls ?? current.toolCalls,
        reports: usage.reports ?? current.reports,
        imports: usage.imports ?? current.imports,
      };
      await txn.put(key, next);
      return next;
    });
  }

  /**
   * Atomically consumes a one-time HMAC confirmation nonce so an already-used
   * confirmationToken or requestState cannot be replayed twice.
   */
  async consumeOneTimeNonce(
    nonce: string,
    ttlMs = 300_000,
    now = Date.now()
  ): Promise<{ ok: boolean }> {
    if (!nonce) return { ok: false };
    return this.ctx.storage.transaction(async (txn) => {
      const map = (await txn.get<Record<string, number>>(KEY_CONSUMED_NONCES)) ?? {};
      if (map[nonce] !== undefined && map[nonce] > now) {
        return { ok: false };
      }
      const next: Record<string, number> = {};
      for (const [k, exp] of Object.entries(map)) {
        if (exp > now) next[k] = exp;
      }
      // Cap stored nonces cleanly while preserving active nonces
      const entries = Object.entries(next).slice(-499);
      const bounded = Object.fromEntries(entries);
      bounded[nonce] = now + ttlMs;
      await txn.put(KEY_CONSUMED_NONCES, bounded);
      return { ok: true };
    });
  }

  /**
   * Releases one reserved/consumed monthly quota slot when downstream durable creation fails
   * or a duplicate idempotent reaction loses the lock race.
   */
  async releaseMonthlyQuota(
    kind: "tool_call" | "report" | "import" = "tool_call",
    now = Date.now()
  ): Promise<MonthlyBillingUsage> {
    const { month } = getUtcMonthWindow(now);
    const key = `billing:usage:${month}`;
    return this.ctx.storage.transaction(async (txn) => {
      const current = (await txn.get<MonthlyBillingUsage>(key)) ?? {
        toolCalls: 0,
        reports: 0,
        imports: 0,
      };
      const next: MonthlyBillingUsage = {
        toolCalls: Math.max(0, current.toolCalls - 1),
        reports: kind === "report" ? Math.max(0, current.reports - 1) : current.reports,
        imports: kind === "import" ? Math.max(0, current.imports - 1) : current.imports,
      };
      await txn.put(key, next);
      return next;
    });
  }

  async getEventReportReaction(
    eventId: string,
    now = Date.now()
  ): Promise<{ runId: string; status: "launching" | "launched" } | null> {
    if (!eventId) return null;
    const map =
      (await this.ctx.storage.get<
        Record<string, { runId: string; status: "launching" | "launched"; updatedAt: number }>
      >("events:report_reactions")) ?? {};
    const entry = map[eventId];
    if (!entry) return null;
    if (entry.status === "launching" && now - entry.updatedAt > 120_000) return null;
    return { runId: entry.runId, status: entry.status };
  }

  async claimEventReportReaction(
    eventId: string,
    runId: string,
    now = Date.now()
  ): Promise<
    | { acquired: true; runId: string }
    | { acquired: false; existingRunId: string; status: "launching" | "launched" }
  > {
    return this.ctx.storage.transaction(async (txn) => {
      const map =
        (await txn.get<
          Record<string, { runId: string; status: "launching" | "launched"; updatedAt: number }>
        >("events:report_reactions")) ?? {};
      const existing = map[eventId];
      if (
        existing &&
        (existing.status === "launched" || now - existing.updatedAt <= 120_000)
      ) {
        return {
          acquired: false,
          existingRunId: existing.runId,
          status: existing.status,
        };
      }
      const nextEntries = Object.entries(map).slice(-199);
      const bounded = Object.fromEntries(nextEntries);
      bounded[eventId] = { runId, status: "launching", updatedAt: now };
      await txn.put("events:report_reactions", bounded);
      return { acquired: true, runId };
    });
  }

  async finalizeEventReportReaction(
    eventId: string,
    runId: string,
    now = Date.now()
  ): Promise<void> {
    await this.ctx.storage.transaction(async (txn) => {
      const map =
        (await txn.get<
          Record<string, { runId: string; status: "launching" | "launched"; updatedAt: number }>
        >("events:report_reactions")) ?? {};
      const existing = map[eventId];
      if (existing && existing.runId === runId) {
        map[eventId] = { runId, status: "launched", updatedAt: now };
        await txn.put("events:report_reactions", map);
      }
    });
  }

  async releaseEventReportReaction(eventId: string, runId: string): Promise<void> {
    await this.ctx.storage.transaction(async (txn) => {
      const map =
        (await txn.get<
          Record<string, { runId: string; status: "launching" | "launched"; updatedAt: number }>
        >("events:report_reactions")) ?? {};
      const existing = map[eventId];
      if (existing && existing.runId === runId && existing.status === "launching") {
        delete map[eventId];
        await txn.put("events:report_reactions", map);
      }
    });
  }
}

/**
 * Resolves the caller's UserState Durable Object stub using the verified `(orgId, userId)`
 * identity from `TenantContext` (`org:<orgId>:user:<userId>`), never from tool arguments.
 */
export function getUserStateStub(
  namespace: DurableObjectNamespace<UserState> | undefined,
  tenantCtx: Pick<TenantContext, "orgId" | "userId">
): { stub: DurableObjectStub<UserState>; objectName: string } {
  if (!namespace) {
    throw new Error("USER_STATE Durable Object binding is not configured.");
  }
  const objectName = tenantObjectName(tenantCtx, "user");
  const id = namespace.idFromName(objectName);
  return { stub: namespace.get(id), objectName };
}

/**
 * Resolves the company-wide billing Durable Object stub keyed strictly by company ID
 * (`org:<orgId>`) via `tenantObjectName(ctx, "org")`.
 */
export function getCompanyBillingStub(
  namespace: DurableObjectNamespace<UserState> | undefined,
  tenantCtx: Pick<TenantContext, "orgId" | "userId">
): { stub: DurableObjectStub<UserState>; objectName: string } {
  if (!namespace) {
    throw new Error("USER_STATE Durable Object binding is not configured.");
  }
  const objectName = tenantObjectName(tenantCtx, "org");
  const id = namespace.idFromName(objectName);
  return { stub: namespace.get(id), objectName };
}
