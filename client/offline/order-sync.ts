import {
  IndexedDbOrderOutbox,
  type CreateOrderPayload,
  type OrderScope,
  type OutboxOperation,
  type SyncFailure,
} from './order-outbox';

export const OFFLINE_SALES_ENABLED = false;
export type DraftSyncState = 'pending_sync' | 'syncing' | 'accepted' | 'blocked' | 'offline';

export type DraftSyncUpdate = {
  operationId?: string;
  state: DraftSyncState;
  orderId?: string;
  orderNumber?: string;
  message?: string;
  result?: unknown;
};

export type OrderSyncRuntime = {
  isOnline(): boolean;
  onOnline(callback: () => void): () => void;
  onOffline(callback: () => void): () => void;
  setTimer(callback: () => void, delayMs: number): ReturnType<typeof setTimeout>;
  clearTimer(timer: ReturnType<typeof setTimeout>): void;
};

export const browserOrderSyncRuntime: OrderSyncRuntime = {
  isOnline: () => typeof navigator === 'undefined' || navigator.onLine,
  onOnline: (callback) => {
    if (typeof window === 'undefined') return () => undefined;
    window.addEventListener('online', callback);
    return () => window.removeEventListener('online', callback);
  },
  onOffline: (callback) => {
    if (typeof window === 'undefined') return () => undefined;
    window.addEventListener('offline', callback);
    return () => window.removeEventListener('offline', callback);
  },
  setTimer: (callback, delayMs) => setTimeout(callback, delayMs),
  clearTimer: (timer) => clearTimeout(timer),
};

export type OrderSyncOptions = {
  outbox: IndexedDbOrderOutbox;
  scope: OrderScope;
  apiBaseUrl: string;
  getAccessToken: () => string | null | Promise<string | null>;
  fetcher?: typeof fetch;
  runtime?: OrderSyncRuntime;
  onUpdate?: (update: DraftSyncUpdate) => void;
  now?: () => number;
};

class HttpSyncError extends Error {
  constructor(readonly failure: SyncFailure) {
    super(failure.message);
    this.name = 'HttpSyncError';
  }
}

function responseMessage(body: unknown, fallback: string): string {
  if (body && typeof body === 'object' && 'error' in body &&
      typeof (body as { error?: unknown }).error === 'string') {
    return (body as { error: string }).error.slice(0, 500);
  }
  return fallback;
}

function parseJson(text: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === 'object' ? value as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

/**
 * Connects the durable outbox to the authenticated order API. Drafts are
 * locally persisted while offline; only an accepted server response can
 * complete an operation. The server creates KDS tickets in the same
 * transaction as order acceptance.
 */
export class OrderSyncCoordinator {
  private readonly fetcher: typeof fetch;
  private readonly runtime: OrderSyncRuntime;
  private readonly now: () => number;
  private readonly listeners: Array<() => void> = [];
  private running?: Promise<void>;
  private timer?: ReturnType<typeof setTimeout>;
  private started = false;

  constructor(private readonly options: OrderSyncOptions) {
    this.fetcher = options.fetcher ?? fetch;
    this.runtime = options.runtime ?? browserOrderSyncRuntime;
    this.now = options.now ?? Date.now;
  }

  async start(): Promise<void> {
    if (this.started) return;
    await this.options.outbox.open();
    this.started = true;
    this.listeners.push(this.runtime.onOnline(() => {
      this.clearScheduled();
      this.emit({ state: 'syncing', message: 'Connection restored; syncing saved drafts.' });
      void this.syncNow();
    }));
    this.listeners.push(this.runtime.onOffline(() => {
      this.clearScheduled();
      this.emit({ state: 'offline', message: 'Offline. Orders are saved as drafts and are not yet sales.' });
    }));
    if (this.runtime.isOnline()) await this.syncNow();
    else this.emit({ state: 'offline', message: 'Offline. Orders are saved as drafts and are not yet sales.' });
  }

  stop(): void {
    this.started = false;
    for (const remove of this.listeners.splice(0)) remove();
    this.clearScheduled();
  }

  /** Persists a draft. It never creates a sale or KDS ticket while offline. */
  async saveDraft(
    payload: CreateOrderPayload,
    beforeSync?: (operation: OutboxOperation) => Promise<void>,
  ): Promise<OutboxOperation> {
    if (!this.started) throw new Error('order sync coordinator must be started before saving drafts');
    const operation = await this.options.outbox.enqueue(this.options.scope, payload, this.now());
    // The host can durably create the local kitchen ticket before an online
    // drain is allowed to accept the cloud order.
    await beforeSync?.(operation);
    this.emit({
      operationId: operation.operationId,
      state: operation.state === 'succeeded' ? 'accepted' : operation.state === 'blocked' ? 'blocked' : 'pending_sync',
      message: 'Saved locally. This is not a sale until the server accepts it.',
    });
    if (this.runtime.isOnline()) void this.syncNow();
    return operation;
  }

  /** Exposed for deterministic tests and an explicit user-triggered retry. */
  syncNow(): Promise<void> {
    if (!this.started || !this.runtime.isOnline()) return Promise.resolve();
    if (this.running) return this.running;
    this.running = this.drain().finally(() => {
      this.running = undefined;
      if (this.started) void this.scheduleNext();
    });
    return this.running;
  }

  private async drain(): Promise<void> {
    while (this.started && this.runtime.isOnline()) {
      const leaseToken = crypto.randomUUID();
      const operation = await this.options.outbox.claimNext(this.options.scope, leaseToken, this.now());
      if (!operation) return;
      this.emit({ operationId: operation.operationId, state: 'syncing' });
      try {
        const token = await this.options.getAccessToken();
        if (!token) throw new HttpSyncError({ status: 401, message: 'Sign in again to sync this draft.' });
        const payload = JSON.parse(operation.payloadJson) as CreateOrderPayload;
        const { cash_payment: cashPayment, local_kitchen_order: _localKitchenOrder, ...orderPayload } = payload;
        const orderResponse = await this.fetcher(`${this.options.apiBaseUrl.replace(/\/+$/, '')}/orders`, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ ...orderPayload, operation_id: operation.operationId }),
        });
        const orderBody = parseJson(await orderResponse.text());
        if (!orderResponse.ok) {
          throw new HttpSyncError({
            status: orderResponse.status,
            message: responseMessage(orderBody, `Order sync failed (HTTP ${orderResponse.status}).`),
            retryAfter: orderResponse.headers.get('Retry-After'),
          });
        }
        if (typeof orderBody.order_id !== 'string' || orderBody.status !== 'submitted') {
          throw new HttpSyncError({ status: 502, message: 'The server response did not confirm order acceptance.' });
        }

        let paymentResult: Record<string, unknown> | undefined;
        if (cashPayment) {
          const paymentResponse = await this.fetcher(
            `${this.options.apiBaseUrl.replace(/\/+$/, '')}/orders/${encodeURIComponent(orderBody.order_id)}/payments/cash`,
            {
              method: 'POST',
              headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
              body: JSON.stringify({
                amount_minor: cashPayment.amount_minor,
                cash_collected: cashPayment.collected,
                idempotency_key: cashPayment.idempotency_key,
              }),
            },
          );
          const paymentBody = parseJson(await paymentResponse.text());
          if (!paymentResponse.ok) {
            throw new HttpSyncError({
              status: paymentResponse.status,
              message: responseMessage(paymentBody, `Cash payment recording failed (HTTP ${paymentResponse.status}).`),
              retryAfter: paymentResponse.headers.get('Retry-After'),
            });
          }
          if (paymentBody.status !== 'recorded' || paymentBody.method !== 'cash') {
            throw new HttpSyncError({ status: 502, message: 'The server did not confirm the cash payment as recorded.' });
          }
          paymentResult = paymentBody;
        }

        const result = { order: orderBody, ...(paymentResult ? { payment: paymentResult } : {}) };
        await this.options.outbox.markSucceeded(
          this.options.scope, operation.operationId, leaseToken, result, this.now(),
        );
        this.emit({
          operationId: operation.operationId,
          state: 'accepted',
          orderId: orderBody.order_id,
          orderNumber: typeof orderBody.order_number === 'string' ? orderBody.order_number : undefined,
          result,
          message: paymentResult
            ? 'Order accepted, cash recorded, and kitchen tickets created.'
            : 'Order accepted and kitchen tickets created.',
        });
      } catch (error) {
        const failure = error instanceof HttpSyncError
          ? error.failure
          : { status: null, message: error instanceof Error ? error.message : 'Network request failed.' };
        const updated = await this.options.outbox.recordFailure(
          this.options.scope, operation.operationId, leaseToken, failure, this.now(),
        );
        this.emit({
          operationId: operation.operationId,
          state: updated.state === 'blocked' ? 'blocked' : 'pending_sync',
          message: updated.lastError ?? 'Draft remains queued for retry.',
        });
        if (updated.state === 'pending') return;
      }
    }
  }

  private async scheduleNext(): Promise<void> {
    this.clearScheduled();
    if (!this.started || !this.runtime.isOnline()) return;
    const operations = await this.options.outbox.list(this.options.scope);
    const next = operations
      .filter((row) => row.state === 'pending')
      .reduce<number | null>((earliest, row) =>
        earliest === null || row.nextAttemptAt < earliest ? row.nextAttemptAt : earliest, null);
    if (next === null) return;
    const delay = Math.max(0, next - this.now());
    this.timer = this.runtime.setTimer(() => {
      this.timer = undefined;
      void this.syncNow();
    }, delay);
  }

  private clearScheduled(): void {
    if (this.timer !== undefined) this.runtime.clearTimer(this.timer);
    this.timer = undefined;
  }

  private emit(update: DraftSyncUpdate): void {
    this.options.onUpdate?.(update);
  }
}
