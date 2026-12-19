export type OrderScope = {
  businessId: string;
  outletId: string;
  deviceId: string;
};

export type CreateOrderPayload = {
  order_type: 'dine_in' | 'takeaway' | 'delivery';
  dining_table_id?: string | null;
  notes?: string | null;
  lines: Array<{
    item_id: string;
    quantity: number;
    modifiers?: string[];
    notes?: string | null;
  }>;
};

export type OutboxState = 'pending' | 'leased' | 'blocked' | 'succeeded';
export type BlockReason = 'conflict' | 'authentication_required' | 'rejected' | 'retry_limit';

export type OutboxOperation = {
  key: string;
  scopeKey: string;
  scope: OrderScope;
  operationId: string;
  operationType: 'create_order';
  payloadJson: string;
  state: OutboxState;
  createdAt: number;
  updatedAt: number;
  attemptCount: number;
  nextAttemptAt: number;
  leaseToken?: string;
  leaseExpiresAt?: number;
  lastError?: string;
  blockReason?: BlockReason;
  resultJson?: string;
};

export type SyncFailure = {
  status: number | null;
  message: string;
  retryAfter?: string | null;
};

const DB_NAME = 'restaurant-pos-offline';
const DB_VERSION = 1;
const STORE = 'operations';
const MAX_ATTEMPTS = 12;
const BASE_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 5 * 60_000;
const MAX_RETRY_AFTER_MS = 60 * 60_000;
const MAX_PAYLOAD_BYTES = 256 * 1024;

function assertScope(scope: OrderScope): void {
  for (const value of [scope.businessId, scope.outletId, scope.deviceId]) {
    if (typeof value !== 'string' || !value.trim() || value.length > 128) {
      throw new TypeError('business, outlet and device scope are required');
    }
  }
}

function scopeKey(scope: OrderScope): string {
  return JSON.stringify([scope.businessId, scope.outletId, scope.deviceId]);
}

function operationKey(scope: OrderScope, operationId: string): string {
  return JSON.stringify([scope.businessId, scope.outletId, scope.deviceId, operationId]);
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'));
  });
}

function transactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error ?? new Error('IndexedDB transaction aborted'));
    transaction.onerror = () => reject(transaction.error ?? new Error('IndexedDB transaction failed'));
  });
}

export function retryDelayMs(
  attempt: number,
  retryAfter: string | null | undefined,
  now: number,
  random: () => number = Math.random,
): number {
  if (retryAfter) {
    const seconds = Number(retryAfter);
    const retryAt = Number.isFinite(seconds) && retryAfter.trim() !== ''
      ? now + Math.max(0, seconds * 1_000)
      : Date.parse(retryAfter);
    if (Number.isFinite(retryAt)) {
      return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, retryAt - now));
    }
  }
  const exponent = Math.min(20, Math.max(0, attempt - 1));
  const ceiling = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * (2 ** exponent));
  const sample = Math.min(1, Math.max(0, random()));
  return Math.floor(sample * ceiling);
}

export function classifySyncFailure(failure: SyncFailure):
  | { action: 'retry'; retryAfter?: string | null }
  | { action: 'block'; reason: BlockReason } {
  if (failure.status === 409) return { action: 'block', reason: 'conflict' };
  if (failure.status === 401) return { action: 'block', reason: 'authentication_required' };
  if (failure.status === 400 || failure.status === 403 || failure.status === 404 || failure.status === 422) {
    return { action: 'block', reason: 'rejected' };
  }
  if (failure.status === null || failure.status === 408 || failure.status === 425 ||
      failure.status === 429 || failure.status >= 500) {
    return { action: 'retry', retryAfter: failure.retryAfter };
  }
  return { action: 'block', reason: 'rejected' };
}

export class IndexedDbOrderOutbox {
  private database?: IDBDatabase;

  constructor(
    private readonly databaseName = DB_NAME,
    private readonly databaseFactory: IDBFactory = indexedDB,
  ) {}

  async open(): Promise<void> {
    if (this.database) return;
    const request = this.databaseFactory.open(this.databaseName, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE)) {
        const store = db.createObjectStore(STORE, { keyPath: 'key' });
        store.createIndex('scopeKey', 'scopeKey', { unique: false });
      }
    };
    this.database = await requestResult(request);
    this.database.onversionchange = () => {
      this.database?.close();
      this.database = undefined;
    };
  }

  close(): void {
    this.database?.close();
    this.database = undefined;
  }

  private db(): IDBDatabase {
    if (!this.database) throw new Error('outbox is not open');
    return this.database;
  }

  async enqueue(scope: OrderScope, payload: CreateOrderPayload, now = Date.now(), operationId = crypto.randomUUID()): Promise<OutboxOperation> {
    assertScope(scope);
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(operationId)) {
      throw new TypeError('operationId must be a UUID');
    }
    if (!payload || !Array.isArray(payload.lines) || payload.lines.length < 1 || payload.lines.length > 100) {
      throw new TypeError('order payload is invalid');
    }
    const payloadJson = JSON.stringify(cloneJson(payload));
    if (new TextEncoder().encode(payloadJson).byteLength > MAX_PAYLOAD_BYTES) {
      throw new RangeError('order payload exceeds the offline storage limit');
    }
    const key = operationKey(scope, operationId);
    const operation: OutboxOperation = {
      key, scopeKey: scopeKey(scope), scope: cloneJson(scope), operationId,
      operationType: 'create_order', payloadJson, state: 'pending',
      createdAt: now, updatedAt: now, attemptCount: 0, nextAttemptAt: now,
    };
    const tx = this.db().transaction(STORE, 'readwrite');
    const store = tx.objectStore(STORE);
    const existing = await requestResult(store.get(key)) as OutboxOperation | undefined;
    if (existing) {
      if (existing.payloadJson !== payloadJson) {
        tx.abort();
        await transactionDone(tx).catch(() => undefined);
        throw new Error('operation ID already exists with a different payload');
      }
      await transactionDone(tx);
      return existing;
    }
    store.add(operation);
    await transactionDone(tx);
    return operation;
  }

  // A readwrite transaction makes claiming atomic across tabs/windows sharing this database.
  async claimNext(scope: OrderScope, leaseToken: string, now = Date.now(), leaseMs = 30_000): Promise<OutboxOperation | null> {
    assertScope(scope);
    if (!leaseToken || leaseToken.length > 128 || !Number.isFinite(leaseMs) || leaseMs < 1_000) {
      throw new TypeError('lease token and lease duration are invalid');
    }
    const tx = this.db().transaction(STORE, 'readwrite');
    const done = transactionDone(tx);
    const store = tx.objectStore(STORE);
    const rows = await requestResult(store.index('scopeKey').getAll(scopeKey(scope))) as OutboxOperation[];
    const candidate = rows
      .filter((row) => (row.state === 'pending' && row.nextAttemptAt <= now) ||
        (row.state === 'leased' && (row.leaseExpiresAt ?? 0) <= now))
      .sort((a, b) => a.createdAt - b.createdAt || a.operationId.localeCompare(b.operationId))[0];
    if (!candidate) {
      await done;
      return null;
    }
    const claimed: OutboxOperation = {
      ...candidate, state: 'leased', leaseToken, leaseExpiresAt: now + leaseMs, updatedAt: now,
    };
    store.put(claimed);
    await done;
    return claimed;
  }

  async markSucceeded(scope: OrderScope, operationId: string, leaseToken: string, result: unknown, now = Date.now()): Promise<void> {
    await this.updateLeased(scope, operationId, leaseToken, now, (row) => ({
      ...row, state: 'succeeded', updatedAt: now, resultJson: JSON.stringify(cloneJson(result)),
      leaseToken: undefined, leaseExpiresAt: undefined, lastError: undefined, blockReason: undefined,
    }));
  }

  async recordFailure(
    scope: OrderScope, operationId: string, leaseToken: string, failure: SyncFailure,
    now = Date.now(), random: () => number = Math.random,
  ): Promise<OutboxOperation> {
    let updated!: OutboxOperation;
    await this.updateLeased(scope, operationId, leaseToken, now, (row) => {
      const classification = classifySyncFailure(failure);
      const attemptCount = row.attemptCount + 1;
      if (classification.action === 'block' || attemptCount >= MAX_ATTEMPTS) {
        updated = {
          ...row, state: 'blocked', attemptCount, updatedAt: now,
          lastError: failure.message.slice(0, 500),
          blockReason: classification.action === 'block' ? classification.reason : 'retry_limit',
          leaseToken: undefined, leaseExpiresAt: undefined,
        };
        return updated;
      }
      updated = {
        ...row, state: 'pending', attemptCount, updatedAt: now,
        nextAttemptAt: now + retryDelayMs(attemptCount, classification.retryAfter, now, random),
        lastError: failure.message.slice(0, 500),
        leaseToken: undefined, leaseExpiresAt: undefined,
      };
      return updated;
    });
    return updated;
  }

  async unblock(scope: OrderScope, operationId: string, now = Date.now()): Promise<void> {
    assertScope(scope);
    const tx = this.db().transaction(STORE, 'readwrite');
    const done = transactionDone(tx);
    const store = tx.objectStore(STORE);
    const key = operationKey(scope, operationId);
    const row = await requestResult(store.get(key)) as OutboxOperation | undefined;
    if (!row) { tx.abort(); await done.catch(() => undefined); throw new Error('operation not found'); }
    if (row.state !== 'blocked') { tx.abort(); await done.catch(() => undefined); throw new Error('only blocked operations can be resumed'); }
    store.put({ ...row, state: 'pending', blockReason: undefined, nextAttemptAt: now, updatedAt: now });
    await done;
  }

  async list(scope: OrderScope): Promise<OutboxOperation[]> {
    assertScope(scope);
    const tx = this.db().transaction(STORE, 'readonly');
    const done = transactionDone(tx);
    const rows = await requestResult(tx.objectStore(STORE).index('scopeKey').getAll(scopeKey(scope))) as OutboxOperation[];
    await done;
    return rows.sort((a, b) => a.createdAt - b.createdAt || a.operationId.localeCompare(b.operationId));
  }

  private async updateLeased(
    scope: OrderScope, operationId: string, leaseToken: string, now: number,
    update: (row: OutboxOperation) => OutboxOperation,
  ): Promise<void> {
    assertScope(scope);
    const tx = this.db().transaction(STORE, 'readwrite');
    const done = transactionDone(tx);
    const store = tx.objectStore(STORE);
    const key = operationKey(scope, operationId);
    const row = await requestResult(store.get(key)) as OutboxOperation | undefined;
    if (!row || row.state !== 'leased' || row.leaseToken !== leaseToken) {
      tx.abort();
      await done.catch(() => undefined);
      throw new Error('operation lease is no longer owned by this worker');
    }
    store.put(update(row));
    await done;
  }
}
