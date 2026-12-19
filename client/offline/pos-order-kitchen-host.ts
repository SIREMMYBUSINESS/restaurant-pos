import type { CloudKitchenStatusReconciler, LocalKitchenCoordinator } from './local-kitchen';
import type { CreateOrderPayload, IndexedDbOrderOutbox, OrderScope, OutboxOperation } from './order-outbox';
import { OrderSyncCoordinator, type DraftSyncUpdate, type OrderSyncRuntime } from './order-sync';
import { OrderKitchenReconciliationLifecycle, type AcceptedOrderTicketResolver } from './order-kitchen-lifecycle';
import type { KitchenStatus, KitchenStatusEvent } from '../../src/local-kitchen-hub';
import type { LocalTicketRecord } from './local-kitchen';

export type PosOrderKitchenHostOptions = {
  outbox: IndexedDbOrderOutbox;
  scope: OrderScope;
  apiBaseUrl: string;
  getAccessToken: () => string | null | Promise<string | null>;
  localKitchen: LocalKitchenCoordinator;
  resolveCloudTicketIds: AcceptedOrderTicketResolver;
  cloudStatus: CloudKitchenStatusReconciler;
  fetcher?: typeof fetch;
  runtime?: OrderSyncRuntime;
  onUpdate?: (update: DraftSyncUpdate) => void;
  onLifecycleError?: (error: unknown, operationId?: string) => void;
};

/**
 * POS host composition root for offline order capture and local-first kitchen.
 * It persists a local kitchen ticket before allowing the cloud sender to run,
 * then links/replays only after the cloud order is authoritatively accepted.
 */
export class PosOrderKitchenHost {
  readonly orderSync: OrderSyncCoordinator;
  readonly lifecycle: OrderKitchenReconciliationLifecycle;
  private readonly pendingLifecycle = new Set<Promise<void>>();
  private started = false;
  private eventPollTimer?: ReturnType<typeof setInterval>;
  private eventPollInFlight = false;

  constructor(private readonly options: PosOrderKitchenHostOptions) {
    this.lifecycle = new OrderKitchenReconciliationLifecycle(
      options.localKitchen, options.cloudStatus, options.resolveCloudTicketIds,
    );
    this.orderSync = new OrderSyncCoordinator({
      outbox: options.outbox,
      scope: options.scope,
      apiBaseUrl: options.apiBaseUrl,
      getAccessToken: options.getAccessToken,
      fetcher: options.fetcher,
      runtime: options.runtime,
      onUpdate: (update) => {
        options.onUpdate?.(update);
        if (update.state === 'accepted' && update.operationId && update.orderId) {
          const task = this.lifecycle.handleOrderSyncUpdate(update);
          this.pendingLifecycle.add(task);
          void task.catch((error) => options.onLifecycleError?.(error, update.operationId))
            .finally(() => this.pendingLifecycle.delete(task));
        }
      },
    });
  }

  async start(): Promise<void> {
    if (this.started) return;
    await this.options.outbox.open();
    await this.options.localKitchen.open();

    // Recover a crash between writing the outbox row and creating the local
    // ticket. Re-running createDraft is idempotent by operation ID.
    const operations = await this.options.outbox.list(this.options.scope);
    for (const operation of operations) {
      const payload = parsePayload(operation);
      if (payload?.local_kitchen_order) {
        await this.options.localKitchen.createDraft(operation.operationId, payload.local_kitchen_order);
      }
    }
    await this.reconcileAcceptedOutboxOperations();

    // Best-effort LAN delivery does not gate cloud sync. The durable local
    // ticket and queued events remain available if the hub is unreachable.
    await this.options.localKitchen.syncPending();
    await this.options.localKitchen.importHubEvents();
    try { await this.lifecycle.resume(); }
    catch (error) { this.options.onLifecycleError?.(error); }

    this.started = true;
    await this.options.onUpdate?.({
      state: 'offline',
      message: 'POS order and local kitchen storage restored.',
    });
    await this.orderSync.start();
    this.eventPollTimer = setInterval(() => { void this.syncKitchenEvents().catch((error) => this.options.onLifecycleError?.(error)); }, 2000);
    await this.waitForLifecycle();
  }

  stop(): void {
    this.started = false;
    if (this.eventPollTimer) clearInterval(this.eventPollTimer);
    this.eventPollTimer = undefined;
    this.orderSync.stop();
    this.options.localKitchen.close();
    this.options.outbox.close();
  }

  async saveDraft(payload: CreateOrderPayload): Promise<OutboxOperation> {
    if (!this.started) throw new Error('POS order/kitchen host must be started before saving drafts');
    if (!payload.local_kitchen_order) {
      throw new TypeError('a local kitchen order snapshot is required for POS draft capture');
    }
    const operation = await this.orderSync.saveDraft(payload, async (saved) => {
      await this.options.localKitchen.createDraft(saved.operationId, payload.local_kitchen_order!);
    });
    if (operation.state === 'succeeded') {
      const accepted = acceptedUpdate(operation);
      if (accepted) await this.lifecycle.handleOrderSyncUpdate(accepted);
    }
    return operation;
  }

  /** Poll the LAN hub, persist cross-device events, and replay cloud-linked events. */
  async syncKitchenEvents(): Promise<number> {
    if (!this.started || this.eventPollInFlight) return 0;
    this.eventPollInFlight = true;
    try {
      await this.options.localKitchen.syncPending();
      const imported = await this.options.localKitchen.importHubEvents();
      await this.lifecycle.resume();
      return imported;
    } finally { this.eventPollInFlight = false; }
  }

  async syncNow(): Promise<void> {
    if (!this.started) throw new Error('POS order/kitchen host is not started');
    await this.orderSync.syncNow();
    await this.syncKitchenEvents();
    await this.waitForLifecycle();
    await this.reconcileAcceptedOutboxOperations();
    try { await this.lifecycle.resume(); }
    catch (error) { this.options.onLifecycleError?.(error); }
    await this.waitForLifecycle();
  }

  /** Apply a local KDS status transition and immediately replay it if cloud-linked. */
  async changeKitchenStatus(localTicketId: string, status: KitchenStatus): Promise<LocalTicketRecord> {
    if (!this.started) throw new Error('POS order/kitchen host must be started before changing kitchen status');
    const updated = await this.options.localKitchen.changeStatus(localTicketId, status);
    if (updated.ticket.cloudOrderId && updated.ticket.cloudTicketIds?.length) {
      await this.options.localKitchen.syncCloudStatusEvents(localTicketId, this.options.cloudStatus);
      return (await this.options.localKitchen.getRecord(localTicketId)) ?? updated;
    }
    return updated;
  }

  private async reconcileAcceptedOutboxOperations(): Promise<void> {
    for (const operation of await this.options.outbox.list(this.options.scope)) {
      if (operation.state !== 'succeeded') continue;
      const accepted = acceptedUpdate(operation);
      if (!accepted) continue;
      try { await this.lifecycle.handleOrderSyncUpdate(accepted); }
      catch (error) { this.options.onLifecycleError?.(error, operation.operationId); }
    }
  }

  private async waitForLifecycle(): Promise<void> {
    while (this.pendingLifecycle.size) await Promise.allSettled([...this.pendingLifecycle]);
  }
}

function parsePayload(operation: OutboxOperation): CreateOrderPayload | null {
  try { return JSON.parse(operation.payloadJson) as CreateOrderPayload; }
  catch { return null; }
}

function acceptedUpdate(operation: OutboxOperation): DraftSyncUpdate | null {
  if (!operation.resultJson) return null;
  try {
    const result: unknown = JSON.parse(operation.resultJson);
    if (!result || typeof result !== 'object') return null;
    const order = (result as { order?: unknown }).order;
    if (!order || typeof order !== 'object' || typeof (order as { order_id?: unknown }).order_id !== 'string') return null;
    return {
      operationId: operation.operationId,
      state: 'accepted',
      orderId: (order as { order_id: string }).order_id,
      result,
    };
  } catch { return null; }
}

function apiUrl(base: string, path: string): string {
  const root = new URL(base);
  if (root.username || root.password || root.search || root.hash ||
      (root.protocol !== 'https:' && !(root.protocol === 'http:' &&
        ['localhost', '127.0.0.1', '[::1]'].includes(root.hostname)))) {
    throw new TypeError('POS API URL must use HTTPS outside loopback and contain no credentials, query or fragment');
  }
  return `${root.toString().replace(/\/+$/, '')}${path}`;
}

async function authorizedFetch(
  fetcher: typeof fetch,
  getAccessToken: () => string | null | Promise<string | null>,
  url: string,
  init: RequestInit = {},
): Promise<Response> {
  const token = await getAccessToken();
  if (!token) throw new Error('authentication_required');
  const response = await fetcher(url, {
    ...init,
    headers: { authorization: `Bearer ${token}`, ...(init.headers ?? {}) },
  });
  if (!response.ok) {
    const body = await response.json().catch(() => ({})) as { error?: unknown };
    throw new Error(typeof body.error === 'string' ? body.error : `POS API request failed (${response.status})`);
  }
  return response;
}

/** Uses the authenticated, outlet-scoped KDS read API; never guesses ticket IDs. */
export function createCloudKdsTicketResolver(options: {
  apiBaseUrl: string;
  getAccessToken: () => string | null | Promise<string | null>;
  fetcher?: typeof fetch;
}): AcceptedOrderTicketResolver {
  const fetcher = options.fetcher ?? fetch;
  const endpoint = apiUrl(options.apiBaseUrl, '/kds/tickets');
  return async (orderId) => {
    const ids: string[] = [];
    let cursor: { created_at: string; id: string } | null = null;
    for (let page = 0; page < 100; page++) {
      const url = new URL(endpoint);
      url.searchParams.set('status', 'queued,preparing,ready,served,cancelled');
      url.searchParams.set('limit', '50');
      if (cursor) {
        url.searchParams.set('cursor_created_at', cursor.created_at);
        url.searchParams.set('cursor_id', cursor.id);
      }
      const response = await authorizedFetch(fetcher, options.getAccessToken, url.toString());
      const body = await response.json() as {
        tickets?: Array<{ id?: unknown; order?: { id?: unknown } }>;
        next_cursor?: { created_at?: unknown; id?: unknown } | null;
      };
      if (!Array.isArray(body.tickets)) throw new Error('cloud_kds_ticket_list_invalid');
      for (const ticket of body.tickets) {
        if (ticket.order?.id === orderId && typeof ticket.id === 'string' && ticket.id) ids.push(ticket.id);
      }
      if (!body.next_cursor) break;
      if (typeof body.next_cursor.created_at !== 'string' || typeof body.next_cursor.id !== 'string') {
        throw new Error('cloud_kds_cursor_invalid');
      }
      cursor = { created_at: body.next_cursor.created_at, id: body.next_cursor.id };
      if (page === 99) throw new Error('cloud_kds_ticket_scan_limit_exceeded');
    }
    const unique = [...new Set(ids)];
    if (!unique.length || unique.length > 10) throw new Error('accepted_order_cloud_ticket_mapping_invalid');
    return unique;
  };
}

/** Authenticated adapter for replaying durable local kitchen status events. */
export function createCloudKdsStatusReconciler(options: {
  apiBaseUrl: string;
  getAccessToken: () => string | null | Promise<string | null>;
  fetcher?: typeof fetch;
}): CloudKitchenStatusReconciler {
  const fetcher = options.fetcher ?? fetch;
  const endpoint = apiUrl(options.apiBaseUrl, '/kds/reconcile-local-status');
  return {
    async reconcile(input: { event: KitchenStatusEvent; orderOperationId: string; cloudTicketIds: string[] }) {
      await authorizedFetch(fetcher, options.getAccessToken, endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          event_id: input.event.eventId,
          local_ticket_id: input.event.localTicketId,
          order_operation_id: input.orderOperationId,
          expected_version: input.event.expectedVersion,
          status: input.event.status,
          cloud_ticket_ids: input.cloudTicketIds,
        }),
      });
    },
  };
}
