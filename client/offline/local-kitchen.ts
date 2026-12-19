import type {
  HubScope, KitchenStatus, LocalKitchenOrder, LocalKitchenTicket, KitchenStatusEvent,
} from '../../src/local-kitchen-hub';

export type LocalTicketDelivery = 'pending_delivery' | 'delivered';
export type LocalTicketRecord = {
  ticket: LocalKitchenTicket;
  delivery: LocalTicketDelivery;
  pendingEvents: KitchenStatusEvent[];
  /** Events acknowledged by the LAN hub but not yet acknowledged by cloud KDS. */
  pendingCloudEvents?: KitchenStatusEvent[];
  hubEventVersion?: number;
};
export interface LocalKitchenStore {
  open?(): Promise<void>;
  close?(): void;
  put(record: LocalTicketRecord): Promise<void>;
  get(scope: HubScope, localTicketId: string): Promise<LocalTicketRecord | null>;
  list(scope: HubScope): Promise<LocalTicketRecord[]>;
  findByOperation?(scope: HubScope, operationId: string): Promise<LocalTicketRecord | null>;
  update(record: LocalTicketRecord): Promise<void>;
}
export interface CloudKitchenStatusReconciler {
  reconcile(input: { event: KitchenStatusEvent; orderOperationId: string; cloudTicketIds: string[] }): Promise<void>;
}
export interface LocalKitchenTransport {
  publish(input: { localTicketId: string; orderOperationId: string; order: LocalKitchenOrder }): Promise<LocalKitchenTicket>;
  transition(event: KitchenStatusEvent): Promise<LocalKitchenTicket>;
  list(): Promise<LocalKitchenTicket[]>;
  listEvents?(localTicketId: string, afterVersion: number): Promise<KitchenStatusEvent[]>;
  reconcile(input: { localTicketId: string; orderOperationId: string; cloudOrderId: string; cloudTicketIds: string[] }): Promise<LocalKitchenTicket>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Fetch adapter for the restaurant-local hub. Use a discovered hostname, not a pinned DHCP address. */
export class FetchLocalKitchenTransport implements LocalKitchenTransport {
  constructor(private readonly baseUrl: string, private readonly getHubToken: () => string | null | Promise<string | null>, private readonly fetcher: typeof fetch = fetch) {
    const parsed = new URL(baseUrl);
    const loopback = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' ||
      parsed.hostname === '[::1]';
    if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) {
      throw new TypeError('local hub transport requires HTTPS outside loopback development');
    }
    if (parsed.username || parsed.password || parsed.search || parsed.hash) {
      throw new TypeError('local hub URL must not contain credentials, query or fragment');
    }
  }
  private async request(path: string, init: RequestInit = {}) {
    const token = await this.getHubToken();
    if (!token) throw new Error('local hub pairing is required');
    const response = await this.fetcher(`${this.baseUrl.replace(/\/+$/, '')}${path}`, {
      ...init, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...init.headers },
    });
    const body = await response.json().catch(() => ({})) as Record<string, unknown>;
    if (!response.ok) throw new Error(typeof body.error === 'string' ? body.error : `local hub request failed (${response.status})`);
    return body;
  }
  async publish(input: { localTicketId: string; orderOperationId: string; order: LocalKitchenOrder }) {
    const body = await this.request('/v1/kitchen/tickets', { method: 'POST', body: JSON.stringify(input) });
    if (!body.ticket || typeof body.ticket !== 'object') throw new Error('local hub returned an invalid ticket');
    return body.ticket as LocalKitchenTicket;
  }
  async transition(event: KitchenStatusEvent) {
    const body = await this.request(`/v1/kitchen/tickets/${encodeURIComponent(event.localTicketId)}/status`, {
      method: 'POST', body: JSON.stringify(event),
    });
    if (!body.ticket || typeof body.ticket !== 'object') throw new Error('local hub returned an invalid ticket');
    return body.ticket as LocalKitchenTicket;
  }
  async list() {
    const body = await this.request('/v1/kitchen/tickets');
    if (!Array.isArray(body.tickets)) throw new Error('local hub returned an invalid ticket list');
    return body.tickets as LocalKitchenTicket[];
  }
  async listEvents(localTicketId: string, afterVersion: number) {
    const query = new URLSearchParams({ after_version: String(afterVersion) });
    const body = await this.request(`/v1/kitchen/tickets/${encodeURIComponent(localTicketId)}/events?${query}`);
    if (!Array.isArray(body.events)) throw new Error('local hub returned an invalid kitchen event list');
    return body.events as KitchenStatusEvent[];
  }
  async reconcile(input: { localTicketId: string; orderOperationId: string; cloudOrderId: string; cloudTicketIds: string[] }) {
    const body = await this.request('/v1/kitchen/reconcile', { method: 'POST', body: JSON.stringify(input) });
    if (!body.ticket || typeof body.ticket !== 'object') throw new Error('local hub returned an invalid ticket');
    return body.ticket as LocalKitchenTicket;
  }
}

/**
 * Saves every ticket locally before attempting LAN delivery. A failed local
 * network send never discards the draft; syncPending can safely replay it.
 */
export class LocalKitchenCoordinator {
  constructor(
    private readonly scope: HubScope,
    private readonly deviceId: string,
    private readonly store: LocalKitchenStore,
    private readonly transport: LocalKitchenTransport,
    private readonly now = Date.now,
    private readonly uuid = () => crypto.randomUUID(),
  ) {}

  async open(): Promise<void> { await this.store.open?.(); }
  close(): void { this.store.close?.(); }

  async createDraft(orderOperationId: string, order: LocalKitchenOrder): Promise<LocalTicketRecord> {
    if (!UUID.test(orderOperationId)) throw new TypeError('order operation ID must be a UUID');
    const localTicketId = this.uuid();
    if (!UUID.test(localTicketId)) throw new TypeError('local ticket ID must be a UUID');
    const timestamp = this.now();
    const ticket: LocalKitchenTicket = {
      localTicketId, orderOperationId, scope: this.scope, sourceDeviceId: this.deviceId,
      order, status: 'queued', version: 1, createdAt: timestamp, updatedAt: timestamp,
    };
    const record: LocalTicketRecord = { ticket, delivery: 'pending_delivery', pendingEvents: [], pendingCloudEvents: [] };
    try {
      await this.store.put(record);
    } catch (error) {
      // A second POS tab can race the same outbox operation. The unique
      // operation index elects one local ticket; exact duplicates reuse it.
      const raced = this.store.findByOperation
        ? await this.store.findByOperation(this.scope, orderOperationId)
        : null;
      if (raced && JSON.stringify(raced.ticket.order) === JSON.stringify(order)) return raced;
      throw error;
    }
    try {
      const delivered = await this.transport.publish({ localTicketId, orderOperationId, order });
      const saved = { ...record, ticket: delivered, delivery: 'delivered' as const };
      await this.store.update(saved);
      return saved;
    } catch {
      return record;
    }
  }

  async changeStatus(localTicketId: string, status: KitchenStatus): Promise<LocalTicketRecord> {
    const record = await this.store.get(this.scope, localTicketId);
    if (!record) throw new Error('local kitchen ticket not found');
    const allowed: Record<KitchenStatus, KitchenStatus | null> = {
      queued: null, preparing: 'queued', ready: 'preparing', served: 'ready',
    };
    if (allowed[status] !== record.ticket.status) throw new Error('invalid local kitchen status transition');
    const event: KitchenStatusEvent = {
      eventId: this.uuid(), localTicketId, expectedVersion: record.ticket.version,
      status, deviceId: this.deviceId, createdAt: this.now(),
    };
    const updatedTicket = { ...record.ticket, status, version: record.ticket.version + 1, updatedAt: event.createdAt };
    const updated: LocalTicketRecord = {
      ...record, ticket: updatedTicket,
      pendingEvents: [...record.pendingEvents, event],
      pendingCloudEvents: [...(record.pendingCloudEvents ?? []), event],
    };
    await this.store.update(updated);
    await this.syncRecord(updated);
    return (await this.store.get(this.scope, localTicketId)) ?? updated;
  }

  async getRecord(localTicketId: string): Promise<LocalTicketRecord | null> {
    return this.store.get(this.scope, localTicketId);
  }

  async syncPending(): Promise<void> {
    for (const record of await this.store.list(this.scope)) await this.syncRecord(record);
  }

  /** Import immutable events written by other LAN devices, preserving per-ticket version order. */
  async importHubEvents(): Promise<number> {
    if (!this.transport.listEvents) return 0;
    let imported = 0;
    for (let record of await this.store.list(this.scope)) {
      const events = await this.transport.listEvents(record.ticket.localTicketId, record.hubEventVersion ?? 0);
      for (const event of events) {
        const cursor = record.hubEventVersion ?? 0;
        if (event.localTicketId !== record.ticket.localTicketId || !Number.isSafeInteger(event.expectedVersion) || event.expectedVersion !== cursor + 1) {
          throw new Error('local hub event sequence is invalid or incomplete');
        }
        if (!(record.pendingCloudEvents ?? []).some((item) => item.eventId === event.eventId)) {
          record = { ...record, pendingCloudEvents: [...(record.pendingCloudEvents ?? []), event] };
          imported++;
        }
        record = { ...record, hubEventVersion: event.expectedVersion,
          ticket: { ...record.ticket, status: event.status, version: event.expectedVersion + 1, updatedAt: event.createdAt } };
        await this.store.update(record);
      }
    }
    return imported;
  }

  async reconcileAcceptedOrder(input: { localTicketId: string; orderOperationId: string; cloudOrderId: string; cloudTicketIds: string[] }): Promise<void> {
    const record = await this.store.get(this.scope, input.localTicketId);
    if (!record || record.ticket.orderOperationId !== input.orderOperationId) throw new Error('local ticket reconciliation mismatch');
    const ticket = await this.transport.reconcile(input);
    await this.store.update({ ...record, ticket });
  }

  /**
   * Link every local ticket for an accepted outbox operation, then replay its
   * queued kitchen events in version order. A failed cloud acknowledgement
   * leaves the event persisted for the next resume attempt.
   */
  async reconcileAcceptedOperation(input: {
    orderOperationId: string; cloudOrderId: string; cloudTicketIds: string[];
  }, reconciler: CloudKitchenStatusReconciler): Promise<number> {
    const records = await this.store.list(this.scope);
    let linked = 0;
    for (const record of records) {
      if (record.ticket.orderOperationId !== input.orderOperationId) continue;
      await this.reconcileAcceptedOrder({
        localTicketId: record.ticket.localTicketId,
        orderOperationId: input.orderOperationId,
        cloudOrderId: input.cloudOrderId,
        cloudTicketIds: input.cloudTicketIds,
      });
      await this.syncCloudStatusEvents(record.ticket.localTicketId, reconciler);
      linked++;
    }
    return linked;
  }

  /** Resume pending cloud acknowledgements after app restart/reconnection. */
  async resumeCloudStatusEvents(reconciler: CloudKitchenStatusReconciler): Promise<void> {
    for (const record of await this.store.list(this.scope)) {
      if (record.ticket.cloudOrderId && record.ticket.cloudTicketIds?.length &&
          (record.pendingCloudEvents?.length ?? 0) > 0) {
        await this.syncCloudStatusEvents(record.ticket.localTicketId, reconciler);
      }
    }
  }

  /** Replays locally queued kitchen events to cloud tickets after order acceptance. */
  async syncCloudStatusEvents(localTicketId: string, reconciler: CloudKitchenStatusReconciler): Promise<void> {
    let record = await this.store.get(this.scope, localTicketId);
    if (!record) throw new Error('local kitchen ticket not found');
    if (!record.ticket.cloudOrderId || !record.ticket.cloudTicketIds?.length) {
      throw new Error('local kitchen ticket is not linked to a cloud-accepted order');
    }
    const cloudTicketIds = [...record.ticket.cloudTicketIds];
    for (const event of [...(record.pendingCloudEvents ?? [])]) {
      await reconciler.reconcile({
        event,
        orderOperationId: record.ticket.orderOperationId,
        cloudTicketIds,
      });
      record = {
        ...record,
        pendingCloudEvents: (record.pendingCloudEvents ?? []).filter((item) => item.eventId !== event.eventId),
      };
      await this.store.update(record);
    }
  }

  private async syncRecord(record: LocalTicketRecord): Promise<void> {
    let current = record;
    if (current.delivery === 'pending_delivery') {
      try {
        const ticket = await this.transport.publish({
          localTicketId: current.ticket.localTicketId,
          orderOperationId: current.ticket.orderOperationId,
          order: current.ticket.order,
        });
        current = { ...current, ticket, delivery: 'delivered' };
        await this.store.update(current);
      } catch { return; }
    }
    for (const event of current.pendingEvents) {
      try {
        const ticket = await this.transport.transition(event);
        current = { ...current, ticket, pendingEvents: current.pendingEvents.filter((item) => item.eventId !== event.eventId) };
        await this.store.update(current);
      } catch { return; }
    }
  }
}

/** IndexedDB persistence for local tickets and queued kitchen status events. */
export class IndexedDbLocalKitchenStore implements LocalKitchenStore {
  private db?: IDBDatabase;
  constructor(private readonly name = 'restaurant-pos-local-kitchen-v1', private readonly factory: IDBFactory = indexedDB) {}
  async open() {
    if (this.db) return;
    const request = this.factory.open(this.name, 2);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains('tickets')) {
        const store = db.createObjectStore('tickets', { keyPath: 'key' });
        store.createIndex('scopeKey', 'scopeKey', { unique: false });
      }
      const store = request.transaction!.objectStore('tickets');
      if (!store.indexNames.contains('operationKey')) {
        store.createIndex('operationKey', 'operationKey', { unique: true });
      }
    };
    this.db = await new Promise<IDBDatabase>((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error ?? new Error('could not open local kitchen storage'));
    });
    this.db.onversionchange = () => { this.db?.close(); this.db = undefined; };
  }
  close() { this.db?.close(); this.db = undefined; }
  private key(scope: HubScope, id: string) { return `${scope.businessId}/${scope.outletId}/${id}`; }
  private scopeKey(scope: HubScope) { return `${scope.businessId}/${scope.outletId}`; }
  private operationKey(scope: HubScope, operationId: string) { return `${this.scopeKey(scope)}/${operationId}`; }
  private async transaction<T>(mode: IDBTransactionMode, action: (store: IDBObjectStore, done: (value: T) => void) => void): Promise<T> {
    if (!this.db) throw new Error('local kitchen store is not open');
    return new Promise<T>((resolve, reject) => {
      const tx = this.db!.transaction('tickets', mode);
      let value!: T;
      action(tx.objectStore('tickets'), (result) => { value = result; });
      tx.oncomplete = () => resolve(value);
      tx.onerror = () => reject(tx.error ?? new Error('local kitchen transaction failed'));
      tx.onabort = () => reject(tx.error ?? new Error('local kitchen transaction aborted'));
    });
  }
  async put(record: LocalTicketRecord) {
    const scopeKey = this.scopeKey(record.ticket.scope);
    await this.transaction<void>('readwrite', (store, done) => {
      store.add({ key: this.key(record.ticket.scope, record.ticket.localTicketId), scopeKey,
        operationKey: this.operationKey(record.ticket.scope, record.ticket.orderOperationId), record });
      done(undefined);
    });
  }
  async update(record: LocalTicketRecord) {
    const scopeKey = this.scopeKey(record.ticket.scope);
    await this.transaction<void>('readwrite', (store, done) => {
      store.put({ key: this.key(record.ticket.scope, record.ticket.localTicketId), scopeKey,
        operationKey: this.operationKey(record.ticket.scope, record.ticket.orderOperationId), record });
      done(undefined);
    });
  }
  async get(scope: HubScope, id: string) {
    return this.transaction<LocalTicketRecord | null>('readonly', (store, done) => {
      const request = store.get(this.key(scope, id));
      request.onsuccess = () => done((request.result as { record: LocalTicketRecord } | undefined)?.record ?? null);
    });
  }
  async list(scope: HubScope) {
    return this.transaction<LocalTicketRecord[]>('readonly', (store, done) => {
      const request = store.index('scopeKey').getAll(this.scopeKey(scope));
      request.onsuccess = () => done((request.result as Array<{ record: LocalTicketRecord }>).map((row) => row.record));
    });
  }
  async findByOperation(scope: HubScope, operationId: string) {
    return this.transaction<LocalTicketRecord | null>('readonly', (store, done) => {
      const request = store.index('operationKey').get(this.operationKey(scope, operationId));
      request.onsuccess = () => done((request.result as { record: LocalTicketRecord } | undefined)?.record ?? null);
    });
  }
}
