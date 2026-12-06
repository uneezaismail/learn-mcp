import { DurableObject } from "cloudflare:workers";
import { tenantObjectName, type TenantContext } from "./tenant";

export const WRITE_RATE_LIMIT_MAX = 20;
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

  /**
   * Atomically checks and records a write-tool call inside the DO storage transaction.
   * Uses a sliding 60-second window so parallel calls serialize cleanly inside one object.
   */
  async consumeWriteRateLimit(
    maxCalls = WRITE_RATE_LIMIT_MAX,
    windowMs = WRITE_RATE_LIMIT_WINDOW_MS,
    now = Date.now()
  ): Promise<WriteRateLimitResult> {
    return this.ctx.storage.transaction(async (txn) => {
      const existing = (await txn.get<number[]>(KEY_WRITE_TIMESTAMPS)) ?? [];
      const cutoff = now - windowMs;
      const active = existing.filter((ts) => ts > cutoff);

      if (active.length >= maxCalls) {
        const oldest = active[0];
        const retryAtMs = oldest + windowMs;
        const retryAfterSeconds = Math.max(1, Math.ceil((retryAtMs - now) / 1000));
        await txn.put(KEY_WRITE_TIMESTAMPS, active);
        return {
          allowed: false,
          limit: maxCalls,
          remaining: 0,
          retryAfterSeconds,
          retryAt: new Date(retryAtMs).toISOString(),
        };
      }

      active.push(now);
      await txn.put(KEY_WRITE_TIMESTAMPS, active);
      return {
        allowed: true,
        limit: maxCalls,
        remaining: Math.max(0, maxCalls - active.length),
        retryAfterSeconds: 0,
        retryAt: new Date(now).toISOString(),
      };
    });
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

    const timestamps = await this.ctx.storage.get<number[]>(KEY_WRITE_TIMESTAMPS);
    if (timestamps) {
      const fresh = timestamps.filter((ts) => ts > now - WRITE_RATE_LIMIT_WINDOW_MS);
      if (fresh.length === 0) {
        await this.ctx.storage.delete(KEY_WRITE_TIMESTAMPS);
      } else if (fresh.length !== timestamps.length) {
        await this.ctx.storage.put(KEY_WRITE_TIMESTAMPS, fresh);
      }
    }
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
