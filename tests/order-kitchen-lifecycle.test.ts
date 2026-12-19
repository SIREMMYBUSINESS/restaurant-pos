import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { IndexedDbLocalKitchenStore, LocalKitchenCoordinator, type LocalKitchenTransport } from '../client/offline/local-kitchen';
import { OrderKitchenReconciliationLifecycle } from '../client/offline/order-kitchen-lifecycle';
import { LocalKitchenHubService, MemoryLocalKitchenRepository, type LocalKitchenOrder } from '../src/local-kitchen-hub';

const LOCAL = '7d7c2e84-5d8a-4e3d-9c77-1a1c2f3b4d5e';
const OP = '8d7c2e84-5d8a-4e3d-9c77-1a1c2f3b4d5e';
const EVENT1 = '9d7c2e84-5d8a-4e3d-9c77-1a1c2f3b4d5e';
const EVENT2 = 'ad7c2e84-5d8a-4e3d-9c77-1a1c2f3b4d5e';
const order: LocalKitchenOrder = { orderType: 'takeaway', lines: [
  { itemId: 'rice', name: 'Jollof rice', quantity: 1, station: 'kitchen' },
] };

describe('order-to-local-kitchen reconciliation lifecycle', () => {
  it('links an accepted order and replays offline kitchen events in version order', async () => {
    const store = new IndexedDbLocalKitchenStore(`lifecycle-${crypto.randomUUID()}`);
    await store.open();
    const hub = new LocalKitchenHubService(new MemoryLocalKitchenRepository());
    let id = 0;
    const ids = [LOCAL, EVENT1, EVENT2];
    const transport: LocalKitchenTransport = {
      async publish(input) { return (await hub.publish({ businessId:'biz', outletId:'outlet', deviceId:'waiter', role:'waiter' }, input)).ticket; },
      async transition(event) { return (await hub.transition({ businessId:'biz', outletId:'outlet', deviceId:'kitchen', role:'kitchen' }, event)).ticket; },
      async list() { return []; },
      async reconcile(input) { return hub.reconcile({ businessId:'biz', outletId:'outlet', deviceId:'waiter', role:'waiter' }, input); },
    };
    const kitchen = new LocalKitchenCoordinator({ businessId:'biz', outletId:'outlet' }, 'waiter', store, transport, () => 100, () => ids[id++]);
    await kitchen.createDraft(OP, order);
    await kitchen.changeStatus(LOCAL, 'preparing');
    await kitchen.changeStatus(LOCAL, 'ready');
    const applied: number[] = [];
    const lifecycle = new OrderKitchenReconciliationLifecycle(kitchen, {
      async reconcile(input) { applied.push(input.event.expectedVersion); },
    }, async () => ['cloud-ticket-kitchen']);
    await lifecycle.handleOrderSyncUpdate({ state:'accepted', operationId:OP, orderId:'cloud-order', result:{} });
    assert.deepEqual(applied, [1, 2]);
    const saved = await store.get({ businessId:'biz', outletId:'outlet' }, LOCAL);
    assert.equal(saved?.pendingCloudEvents?.length, 0);
    assert.equal(saved?.ticket.cloudOrderId, 'cloud-order');
    store.close();
  });

  it('retains interrupted acknowledgements and resumes after a restart', async () => {
    const dbName = `lifecycle-restart-${crypto.randomUUID()}`;
    const store = new IndexedDbLocalKitchenStore(dbName);
    await store.open();
    const hub = new LocalKitchenHubService(new MemoryLocalKitchenRepository());
    let n = 0;
    const ids = [LOCAL, EVENT1];
    const transport: LocalKitchenTransport = {
      async publish(input) { return (await hub.publish({ businessId:'biz', outletId:'outlet', deviceId:'waiter', role:'waiter' }, input)).ticket; },
      async transition(event) { return (await hub.transition({ businessId:'biz', outletId:'outlet', deviceId:'kitchen', role:'kitchen' }, event)).ticket; },
      async list() { return []; },
      async reconcile(input) { return hub.reconcile({ businessId:'biz', outletId:'outlet', deviceId:'waiter', role:'waiter' }, input); },
    };
    const kitchen = new LocalKitchenCoordinator({ businessId:'biz', outletId:'outlet' }, 'waiter', store, transport, () => 100, () => ids[n++]);
    await kitchen.createDraft(OP, order);
    await kitchen.changeStatus(LOCAL, 'preparing');
    await kitchen.reconcileAcceptedOrder({ localTicketId:LOCAL, orderOperationId:OP, cloudOrderId:'cloud-order', cloudTicketIds:['cloud-ticket'] });
    await assert.rejects(() => kitchen.syncCloudStatusEvents(LOCAL, { async reconcile() { throw new Error('offline'); } }), /offline/);
    store.close();

    const reopened = new IndexedDbLocalKitchenStore(dbName);
    await reopened.open();
    const resumed = new LocalKitchenCoordinator({ businessId:'biz', outletId:'outlet' }, 'waiter', reopened, transport);
    let calls = 0;
    const lifecycle = new OrderKitchenReconciliationLifecycle(resumed, { async reconcile() { calls++; } }, async () => ['cloud-ticket']);
    await lifecycle.resume();
    assert.equal(calls, 1);
    assert.equal((await reopened.get({ businessId:'biz', outletId:'outlet' }, LOCAL))?.pendingCloudEvents?.length, 0);
    reopened.close();
  });
});
