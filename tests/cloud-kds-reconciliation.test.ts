import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  IndexedDbLocalKitchenStore, LocalKitchenCoordinator, type LocalKitchenTransport,
} from '../client/offline/local-kitchen';
import { FetchCloudKitchenStatusReconciler } from '../client/offline/cloud-kds-reconciliation';
import { LocalKitchenHubService, MemoryLocalKitchenRepository, type LocalKitchenOrder } from '../src/local-kitchen-hub';

const LOCAL_TICKET = '7d7c2e84-5d8a-4e3d-9c77-1a1c2f3b4d5e';
const OPERATION = '8d7c2e84-5d8a-4e3d-9c77-1a1c2f3b4d5e';
const EVENT = '9d7c2e84-5d8a-4e3d-9c77-1a1c2f3b4d5e';
const order: LocalKitchenOrder = {
  orderType: 'takeaway',
  lines: [{ itemId: 'item-1', name: 'Jollof rice', quantity: 1, station: 'kitchen' }],
};

describe('cloud KDS reconciliation client', () => {
  it('sends an authenticated idempotent event and validates the cloud acknowledgement', async () => {
    let requestUrl = '';
    let body: Record<string, unknown> = {};
    const reconciler = new FetchCloudKitchenStatusReconciler({
      apiBaseUrl: 'https://api.example.test/',
      getAccessToken: () => 'staff-session-token',
      fetcher: (async (input: RequestInfo | URL, init?: RequestInit) => {
        requestUrl = String(input);
        assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer staff-session-token');
        body = JSON.parse(String(init?.body));
        return new Response(JSON.stringify({ event_id: EVENT, status: 'preparing', replayed: false }), { status: 200 });
      }) as typeof fetch,
    });
    await reconciler.reconcile({
      event: { eventId: EVENT, localTicketId: LOCAL_TICKET, expectedVersion: 1,
        status: 'preparing', deviceId: 'local-device', createdAt: 100 },
      orderOperationId: OPERATION, cloudTicketIds: ['cloud-ticket-1', 'cloud-ticket-2'],
    });
    assert.equal(requestUrl, 'https://api.example.test/kds/reconcile-local-status');
    assert.deepEqual(body, {
      event_id: EVENT, local_ticket_id: LOCAL_TICKET, order_operation_id: OPERATION,
      expected_version: 1, status: 'preparing', cloud_ticket_ids: ['cloud-ticket-1', 'cloud-ticket-2'],
    });
  });

  it('retains local status events until cloud acknowledges them', async () => {
    const store = new IndexedDbLocalKitchenStore(`cloud-kds-sync-${crypto.randomUUID()}`);
    await store.open();
    const hub = new LocalKitchenHubService(new MemoryLocalKitchenRepository());
    let reachable = false;
    const transport: LocalKitchenTransport = {
      async publish(input) {
        if (!reachable) throw new Error('LAN unavailable');
        return (await hub.publish({
          businessId: 'biz-1', outletId: 'outlet-1', deviceId: 'waiter-device', role: 'waiter',
        }, input)).ticket;
      },
      async transition(event) {
        if (!reachable) throw new Error('LAN unavailable');
        return (await hub.transition({
          businessId: 'biz-1', outletId: 'outlet-1', deviceId: 'kitchen-device', role: 'kitchen',
        }, event)).ticket;
      },
      async list() { return []; },
      async reconcile(input) {
        const ticket = (await hub.reconcile({
          businessId: 'biz-1', outletId: 'outlet-1', deviceId: 'waiter-device', role: 'waiter',
        }, input));
        return ticket;
      },
    };
    let idIndex = 0;
    const ids = [LOCAL_TICKET, EVENT];
    const coordinator = new LocalKitchenCoordinator(
      { businessId: 'biz-1', outletId: 'outlet-1' }, 'waiter-device', store, transport,
      () => 100, () => ids[idIndex++],
    );
    const draft = await coordinator.createDraft(OPERATION, order);
    assert.equal(draft.delivery, 'pending_delivery');
    reachable = true;
    await coordinator.syncPending();
    await coordinator.reconcileAcceptedOrder({
      localTicketId: LOCAL_TICKET, orderOperationId: OPERATION,
      cloudOrderId: 'cloud-order-1', cloudTicketIds: ['cloud-ticket-1'],
    });
    await coordinator.changeStatus(LOCAL_TICKET, 'preparing');
    const before = await store.get({ businessId: 'biz-1', outletId: 'outlet-1' }, LOCAL_TICKET);
    assert.equal(before?.pendingEvents.length, 0); // LAN hub has acknowledged the event.
    assert.equal(before?.pendingCloudEvents?.length, 1); // Cloud acknowledgement is still outstanding.

    let acknowledgements = 0;
    const cloud = {
      async reconcile() { acknowledgements++; },
    };
    await coordinator.syncCloudStatusEvents(LOCAL_TICKET, cloud);
    const after = await store.get({ businessId: 'biz-1', outletId: 'outlet-1' }, LOCAL_TICKET);
    assert.equal(acknowledgements, 1);
    assert.equal(after?.pendingCloudEvents?.length, 0);
    store.close();
  });

  it('does not discard an event when cloud reconciliation fails', async () => {
    const store = new IndexedDbLocalKitchenStore(`cloud-kds-failure-${crypto.randomUUID()}`);
    await store.open();
    const hub = new LocalKitchenHubService(new MemoryLocalKitchenRepository());
    let lanOnline = true;
    const transport: LocalKitchenTransport = {
      async publish(input) { return (await hub.publish({
        businessId: 'biz-1', outletId: 'outlet-1', deviceId: 'waiter-device', role: 'waiter',
      }, input)).ticket; },
      async transition(event) { if (!lanOnline) throw new Error('LAN unavailable'); return (await hub.transition({
        businessId: 'biz-1', outletId: 'outlet-1', deviceId: 'kitchen-device', role: 'kitchen',
      }, event)).ticket; },
      async list() { return []; },
      async reconcile(input) { return hub.reconcile({
        businessId: 'biz-1', outletId: 'outlet-1', deviceId: 'waiter-device', role: 'waiter',
      }, input); },
    };
    const ids = [LOCAL_TICKET, EVENT];
    let next = 0;
    const coordinator = new LocalKitchenCoordinator(
      { businessId: 'biz-1', outletId: 'outlet-1' }, 'waiter-device', store, transport,
      () => 100, () => ids[next++],
    );
    await coordinator.createDraft(OPERATION, order);
    await coordinator.reconcileAcceptedOrder({
      localTicketId: LOCAL_TICKET, orderOperationId: OPERATION,
      cloudOrderId: 'cloud-order-1', cloudTicketIds: ['cloud-ticket-1'],
    });
    lanOnline = false;
    await coordinator.changeStatus(LOCAL_TICKET, 'preparing');
    await assert.rejects(() => coordinator.syncCloudStatusEvents(LOCAL_TICKET, {
      async reconcile() { throw new Error('cloud unavailable'); },
    }), /cloud unavailable/);
    const saved = await store.get({ businessId: 'biz-1', outletId: 'outlet-1' }, LOCAL_TICKET);
    assert.equal(saved?.pendingCloudEvents?.length, 1);
    store.close();
  });
});
