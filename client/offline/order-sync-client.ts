import {
  IndexedDbOrderOutbox,
  type CreateOrderPayload,
  type OrderScope,
  type OutboxOperation,
  type SyncFailure,
} from './order-outbox';

export const OFFLINE_ORDER_CAPTURE_ENABLED = false;
const DEFAULT_RETRY_INTERVAL_MS = 15_000;
const MAX_BATCH_PER_WAKE = 10;

export class OfflineSalesDisabledError extends Error {
  readonly code = 'OFFLINE_SALES_DISABLED';
  constructor() {
    super('Offline order capture is disabled. Reconnect before starting a new order.');
    this.name = 'OfflineSalesDisabledError';
  }
}

export type SubmitOrderResult =
  | { state: 'confirmed'; operation: OutboxOperation; serverResult: unknown }
  | { state: 'sync_pending'; operation: OutboxOperation; message: string };

export type OrderSyncClientOptions = {
  outbox: IndexedDbOrderOutbox;
  scope: OrderScope;
  endpoint: string;
  getAccessToken: () => string | null | Promise<string | null>;
  isOnline?: () => boolean;
  fetcher?: typeof fetch;
  now?: () => number;
  random?: () => number;
};

function parseErrorMessage(body: unknown, fallback: string): string {
  if (body && typeof body === 'object' && 'error' in body &&
      typeof (body as { error?: unknown }).error === 'string') {
    return (body as { error: string }).error.slice(0, 500);
  }
  return fallback;
}

export class OrderSyncClient {
  private readonly isOnline: () => boolean;
  private readonly fetcher: typeof fetch;
  private readonly now: () => number;
  private readonly random: () => number;

  constructor(private readonly options: OrderSyncClientOptions) {
    this.isOnline = options.isOnline ?? (() => navigator.onLine);
    this.fetcher = options.fetcher ?? fetch;
    this.now = options.now ?? Date.now;
    this.random = options.random ?? Math.random;
  }

  async open(): Promise<void> {
    await this.options.outbox.open();
  }

  async submit(payload: CreateOrderPayload): Promise<SubmitOrderResult> {
    // Do not accept a new sale while already offline. If connectivity drops after
    // this check, the durable operation remains pending and is retried idempotently.
    if (!this.isOnline() && !OFFLINE_ORDER_CAPTURE_ENABLED) {
      throw new OfflineSalesDisabledError();
    }

    const operation = await this.options.outbox.enqueue(this.options.scope, payload, this.now());
    await this.drainAvailable(1);
    const latest = (await this.options.outbox.list(this.options.scope))
      .find((row) => row.operationId === operation.operationId);
    if (!latest) throw new Error('order operation disappeared from the local outbox');

    if (latest.state === 'succeeded' && latest.resultJson) {
      return {
        state: 'confirmed',
        operation: latest,
        serverResult: JSON.parse(latest.resultJson) as unknown,
      };
    }
    return {
      state: 'sync_pending',
      operation: latest,
      message: latest.state === 'blocked'
        ? 'Order sync is blocked and requires staff attention.'
        : 'Order is not yet confirmed by the server. Do not prepare or charge it until confirmation.',
    };
  }

  async drainAvailable(limit = MAX_BATCH_PER_WAKE): Promise<number> {
    if (!this.isOnline()) return 0;
    let processed = 0;
    while (processed < limit && this.isOnline()) {
      const operation = await this.drainOne();
      if (!operation) break;
      processed++;
    }
    return processed;
  }

  async drainOne(): Promise<OutboxOperation | null> {
    if (!this.isOnline()) return null;
    const leaseToken = crypto.randomUUID();
    const operation = await this.options.outbox.claimNext(this.options.scope, leaseToken, this.now());
    if (!operation) return null;

    try {
      const token = await this.options.getAccessToken();
      if (!token) {
        const failure: SyncFailure = { status: 401, message: 'staff session is unavailable; sign in again' };
        await this.options.outbox.recordFailure(this.options.scope, operation.operationId, leaseToken, failure, this.now(), this.random);
        return (await this.findOperation(operation.operationId)) ?? operation;
      }

      const payload = JSON.parse(operation.payloadJson) as CreateOrderPayload;
      const response = await this.fetcher(this.options.endpoint, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ ...payload, operation_id: operation.operationId }),
      });
      if (response.ok) {
        const result: unknown = await response.json();
        await this.options.outbox.markSucceeded(
          this.options.scope, operation.operationId, leaseToken, result, this.now(),
        );
      } else {
        const responseBody: unknown = await response.json().catch(() => null);
        const failure: SyncFailure = {
          status: response.status,
          message: parseErrorMessage(responseBody, `order sync failed with HTTP ${response.status}`),
          retryAfter: response.headers.get('Retry-After'),
        };
        await this.options.outbox.recordFailure(
          this.options.scope, operation.operationId, leaseToken, failure, this.now(), this.random,
        );
      }
    } catch (error) {
      // A transport failure is ambiguous: the server may have committed the order.
      // Retry only with the same operation ID and exact payload.
      const failure: SyncFailure = {
        status: null,
        message: error instanceof Error ? error.message : 'network request failed',
      };
      await this.options.outbox.recordFailure(
        this.options.scope, operation.operationId, leaseToken, failure, this.now(), this.random,
      );
    }
    return (await this.findOperation(operation.operationId)) ?? operation;
  }

  async listOperations(): Promise<OutboxOperation[]> {
    return this.options.outbox.list(this.options.scope);
  }

  async resumeAfterReauthentication(): Promise<number> {
    const rows = await this.options.outbox.list(this.options.scope);
    let resumed = 0;
    for (const row of rows) {
      if (row.state === 'blocked' && row.blockReason === 'authentication_required') {
        await this.options.outbox.unblock(this.options.scope, row.operationId);
        resumed++;
      }
    }
    return resumed;
  }

  private async findOperation(operationId: string): Promise<OutboxOperation | undefined> {
    return (await this.options.outbox.list(this.options.scope))
      .find((row) => row.operationId === operationId);
  }
}

export type SchedulerHost = {
  online(): boolean;
  visible(): boolean;
  addEventListener(type: 'online' | 'visibilitychange', listener: () => void): void;
  removeEventListener(type: 'online' | 'visibilitychange', listener: () => void): void;
  setInterval(callback: () => void, milliseconds: number): unknown;
  clearInterval(handle: unknown): void;
};

export function browserSchedulerHost(): SchedulerHost {
  return {
    online: () => navigator.onLine,
    visible: () => document.visibilityState === 'visible',
    addEventListener: (type, listener) => {
      if (type === 'online') window.addEventListener(type, listener);
      else document.addEventListener(type, listener);
    },
    removeEventListener: (type, listener) => {
      if (type === 'online') window.removeEventListener(type, listener);
      else document.removeEventListener(type, listener);
    },
    setInterval: (callback, milliseconds) => window.setInterval(callback, milliseconds),
    clearInterval: (handle) => window.clearInterval(handle as number),
  };
}

export class OrderSyncScheduler {
  private interval?: unknown;
  private running = false;
  private draining = false;
  private readonly onWake = () => { void this.wake(); };

  constructor(
    private readonly client: OrderSyncClient,
    private readonly host: SchedulerHost = browserSchedulerHost(),
    private readonly intervalMs = DEFAULT_RETRY_INTERVAL_MS,
  ) {}

  start(): void {
    if (this.running) return;
    this.running = true;
    this.host.addEventListener('online', this.onWake);
    this.host.addEventListener('visibilitychange', this.onWake);
    this.interval = this.host.setInterval(this.onWake, this.intervalMs);
    void this.wake();
  }

  stop(): void {
    if (!this.running) return;
    this.running = false;
    this.host.removeEventListener('online', this.onWake);
    this.host.removeEventListener('visibilitychange', this.onWake);
    if (this.interval !== undefined) this.host.clearInterval(this.interval);
    this.interval = undefined;
  }

  async wake(): Promise<void> {
    if (!this.running || this.draining || !this.host.online() || !this.host.visible()) return;
    this.draining = true;
    try {
      await this.client.drainAvailable();
    } finally {
      this.draining = false;
    }
  }
}
