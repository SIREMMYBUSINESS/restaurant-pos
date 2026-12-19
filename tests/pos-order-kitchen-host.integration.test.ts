import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { IndexedDbOrderOutbox } from '../client/offline/order-outbox';
import { IndexedDbLocalKitchenStore, LocalKitchenCoordinator, type LocalKitchenTransport } from '../client/offline/local-kitchen';
import { PosOrderKitchenHost, createCloudKdsStatusReconciler, createCloudKdsTicketResolver } from '../client/offline/pos-order-kitchen-host';
import { LocalKitchenHubService, MemoryLocalKitchenRepository, type LocalKitchenOrder } from '../src/local-kitchen-hub';
import type { OrderSyncRuntime } from '../client/offline/order-sync';

const OP = '7d7c2e84-5d8a-4e3d-9c77-1a1c2f3b4d5e';
const LOCAL = '8d7c2e84-5d8a-4e3d-9c77-1a1c2f3b4d5e';
const EVENT = '9d7c2e84-5d8a-4e3d-9c77-1a1c2f3b4d5e';
const localOrder: LocalKitchenOrder = {
  orderType: 'takeaway',
  lines: [{ itemId: 'rice', name: 'Jollof rice', quantity: 1, station: 'kitchen' }],
};

class Runtime implements OrderSyncRuntime {
  online = false;
  isOnline() { return this.online; }
  onOnline(callback: () => void) { this.onlineHandler = callback; return () => { this.onlineHandler = undefined; }; }
  onOffline(callback: () => void) { this.offlineHandler = callback; return () => { this.offlineHandler = undefined; }; }
  private onlineHandler?: () => void;
  private offlineHandler?: () => void;
  setOnline(value: boolean) {
    this.online = value;
    if (value) this.onlineHandler?.(); else this.offlineHandler?.();
  }
  setTimer(callback: () => void, delayMs: number) { return setTimeout(callback, delayMs); }
  clearTimer(timer: ReturnType<typeof setTimeout>) { clearTimeout(timer); }
}

function localKitchen(name: string) {
  const store = new IndexedDbLocalKitchenStore(name);
  const hub = new LocalKitchenHubService(new MemoryLocalKitchenRepository());
  const transport: LocalKitchenTransport = {
    async publish(input) { return (await hub.publish({ businessId:'biz', outletId:'outlet', deviceId:'waiter', role:'waiter' }, input)).ticket; },
    async transition(event) { return (await hub.transition({ businessId:'biz', outletId:'outlet', deviceId:'kitchen', role:'kitchen' }, event)).ticket; },
    async list() { return []; },
    async reconcile(input) { return hub.reconcile({ businessId:'biz', outletId:'outlet', deviceId:'waiter', role:'waiter' }, input); },
  };
  let idIndex = 0;
  const ids = [LOCAL, EVENT];
  return { store, coordinator: new LocalKitchenCoordinator({ businessId:'biz', outletId:'outlet' }, 'waiter', store, transport, () => 100, () => ids[idIndex++] ?? crypto.randomUUID()) };
}

function fakeFetch(options: { failFirstCloudReplay?: boolean } = {}) {
  const calls: Array<{ path: string; body?: Record<string, unknown> }> = [];
  let replayFailuresRemaining = options.failFirstCloudReplay ? 2 : 0;
  const fetcher: typeof fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    const body = init.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
    calls.push({ path: url.pathname, body });
    if (url.pathname === '/orders' && init.method === 'POST') {
      assert.equal(body?.local_kitchen_order, undefined);
      return Response.json({ order_id:'cloud-order', order_number:'A-1', status:'submitted' }, { status:201 });
    }
    if (url.pathname === '/kds/tickets' && init.method !== 'POST') {
      return Response.json({ tickets:[{ id:'cloud-ticket-kitchen', order:{ id:'cloud-order' } }], next_cursor:null });
    }
    if (url.pathname === '/kds/reconcile-local-status' && init.method === 'POST') {
      if (replayFailuresRemaining > 0) {
        replayFailuresRemaining--;
        return Response.json({ error:'temporarily unavailable' }, { status:503 });
      }
      return Response.json({ event_id:body?.event_id, replayed:false, tickets:[] });
    }
    return Response.json({ error:'unexpected request' }, { status:404 });
  };
  return { fetcher, calls };
}

describe('POS host order/local-kitchen lifecycle integration', () => {
  it('creates only one local ticket when the same order operation races across tabs', async () => {
    const local = localKitchen(`host-race-${crypto.randomUUID()}`);
    await local.coordinator.open();
    const [first, second] = await Promise.all([
      local.coordinator.createDraft(OP, localOrder),
      local.coordinator.createDraft(OP, localOrder),
    ]);
    assert.equal(first.ticket.localTicketId, second.ticket.localTicketId);
    assert.equal((await local.store.list({ businessId:'biz', outletId:'outlet' })).length, 1);
    local.coordinator.close();
  });

  it('publishes a durable local ticket offline, then resolves and replays after cloud acceptance', async () => {
    const runtime = new Runtime();
    const local = localKitchen(`host-offline-${crypto.randomUUID()}`);
    const outbox = new IndexedDbOrderOutbox(`host-outbox-${crypto.randomUUID()}`);
    const { fetcher, calls } = fakeFetch();
    const host = new PosOrderKitchenHost({
      outbox, scope:{ businessId:'biz', outletId:'outlet', deviceId:'waiter' },
      apiBaseUrl:'https://api.example.test', getAccessToken:()=>'session-token',
      localKitchen:local.coordinator,
      resolveCloudTicketIds:createCloudKdsTicketResolver({ apiBaseUrl:'https://api.example.test', getAccessToken:()=>'session-token', fetcher }),
      cloudStatus:createCloudKdsStatusReconciler({ apiBaseUrl:'https://api.example.test', getAccessToken:()=>'session-token', fetcher }),
      fetcher, runtime,
    });
    await host.start();
    const saved = await host.saveDraft({
      order_type:'takeaway', lines:[{ item_id:'rice', quantity:1 }],
      local_kitchen_order:localOrder,
    });
    assert.equal(saved.state, 'pending');
    const localRows = await local.store.list({ businessId:'biz', outletId:'outlet' });
    assert.equal(localRows.length, 1);
    assert.equal(localRows[0].delivery, 'delivered');
    assert.equal(calls.some((call) => call.path === '/orders'), false);

    await host.changeKitchenStatus(localRows[0].ticket.localTicketId, 'preparing');
    assert.equal((await local.store.get({ businessId:'biz', outletId:'outlet' }, localRows[0].ticket.localTicketId))?.pendingCloudEvents?.length, 1);

    runtime.setOnline(true);
    await host.syncNow();
    assert.equal((await outbox.list({ businessId:'biz', outletId:'outlet', deviceId:'waiter' }))[0].state, 'succeeded');
    const linked = await local.store.get({ businessId:'biz', outletId:'outlet' }, localRows[0].ticket.localTicketId);
    assert.equal(linked?.ticket.cloudOrderId, 'cloud-order');
    assert.deepEqual(linked?.ticket.cloudTicketIds, ['cloud-ticket-kitchen']);
    assert.equal(linked?.pendingCloudEvents?.length, 0);
    assert.equal(calls.filter((call) => call.path === '/kds/reconcile-local-status').length, 1);
    host.stop();
  });

  it('recovers an interrupted cloud acknowledgement after a host restart without duplicating the local ticket', async () => {
    const runtime = new Runtime();
    const dbName = `host-restart-${crypto.randomUUID()}`;
    const outbox = new IndexedDbOrderOutbox(`${dbName}-outbox`);
    const local = localKitchen(`${dbName}-kitchen`);
    const firstFetch = fakeFetch({ failFirstCloudReplay:true });
    const createHost = (fetcher: typeof fetch) => new PosOrderKitchenHost({
      outbox, scope:{ businessId:'biz', outletId:'outlet', deviceId:'waiter' },
      apiBaseUrl:'https://api.example.test', getAccessToken:()=>'session-token',
      localKitchen:local.coordinator,
      resolveCloudTicketIds:createCloudKdsTicketResolver({ apiBaseUrl:'https://api.example.test', getAccessToken:()=>'session-token', fetcher }),
      cloudStatus:createCloudKdsStatusReconciler({ apiBaseUrl:'https://api.example.test', getAccessToken:()=>'session-token', fetcher }),
      fetcher, runtime,
    });
    const host = createHost(firstFetch.fetcher);
    await host.start();
    await host.saveDraft({ order_type:'takeaway', lines:[{ item_id:'rice', quantity:1 }], local_kitchen_order:localOrder });
    await host.changeKitchenStatus(LOCAL, 'preparing');
    runtime.setOnline(true);
    await host.syncNow();
    const rows = await local.store.list({ businessId:'biz', outletId:'outlet' });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].pendingCloudEvents?.length, 1);
    assert.equal((await outbox.list({ businessId:'biz', outletId:'outlet', deviceId:'waiter' }))[0].state, 'succeeded');
    host.stop();

    const secondFetch = fakeFetch();
    const restarted = createHost(secondFetch.fetcher);
    await restarted.start();
    const recovered = await local.store.list({ businessId:'biz', outletId:'outlet' });
    assert.equal(recovered.length, 1);
    assert.equal(recovered[0].pendingCloudEvents?.length, 0);
    assert.equal(recovered[0].ticket.cloudOrderId, 'cloud-order');
    assert.ok(secondFetch.calls.some((call) => call.path === '/kds/reconcile-local-status'));
    restarted.stop();
  });
});
