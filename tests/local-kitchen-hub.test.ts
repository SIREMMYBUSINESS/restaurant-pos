import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  LocalKitchenHubService, MemoryLocalKitchenRepository, type HubIdentity, type LocalKitchenOrder,
} from '../src/local-kitchen-hub';
import { IndexedDbLocalKitchenStore, LocalKitchenCoordinator, type LocalKitchenTransport } from '../client/offline/local-kitchen';

const UUID_A = '7d7c2e84-5d8a-4e3d-9c77-1a1c2f3b4d5e';
const UUID_B = '8d7c2e84-5d8a-4e3d-9c77-1a1c2f3b4d5e';
const UUID_C = '9d7c2e84-5d8a-4e3d-9c77-1a1c2f3b4d5e';
const identity: HubIdentity = { businessId: 'biz-1', outletId: 'outlet-1', deviceId: 'waiter-tablet', role: 'waiter' };
const order: LocalKitchenOrder = { orderType: 'takeaway', lines: [{ itemId: 'item-1', name: 'Jollof rice', quantity: 2, station: 'kitchen' }] };

describe('local-first kitchen hub', () => {
  it('delivers offline draft to kitchen locally without creating a cloud sale', async () => {
    const hub = new LocalKitchenHubService(new MemoryLocalKitchenRepository(), () => 100);
    const result = await hub.publish(identity, { localTicketId: UUID_A, orderOperationId: UUID_B, order });
    assert.equal(result.ticket.status, 'queued');
    assert.equal(result.ticket.cloudOrderId, undefined);
    assert.equal(result.replayed, false);
    const replay = await hub.publish(identity, { localTicketId: UUID_A, orderOperationId: UUID_B, order });
    assert.equal(replay.replayed, true);
    assert.equal((await hub.list({ ...identity, role: 'kitchen' })).length, 1);
  });

  it('rejects cross-outlet reads and conflicting reuse of a local ticket ID', async () => {
    const hub = new LocalKitchenHubService(new MemoryLocalKitchenRepository());
    await hub.publish(identity, { localTicketId: UUID_A, orderOperationId: UUID_B, order });
    assert.equal((await hub.list({ ...identity, outletId: 'outlet-2', role: 'kitchen' })).length, 0);
    await assert.rejects(
      () => hub.publish(identity, { localTicketId: UUID_A, orderOperationId: UUID_C, order }),
      /ticket_conflict/,
    );
  });

  it('enforces kitchen and waiter status roles, CAS versions, and event idempotency', async () => {
    const hub = new LocalKitchenHubService(new MemoryLocalKitchenRepository());
    await hub.publish(identity, { localTicketId: UUID_A, orderOperationId: UUID_B, order });
    const preparing = await hub.transition(
      { ...identity, role: 'kitchen' },
      { eventId: UUID_C, localTicketId: UUID_A, expectedVersion: 1, status: 'preparing', deviceId: 'ignored', createdAt: 2 },
    );
    assert.equal(preparing.ticket.version, 2);
    assert.equal(preparing.ticket.status, 'preparing');
    const replay = await hub.transition(
      { ...identity, role: 'kitchen' },
      { eventId: UUID_C, localTicketId: UUID_A, expectedVersion: 1, status: 'preparing', deviceId: 'ignored', createdAt: 2 },
    );
    assert.equal(replay.replayed, true);
    await assert.rejects(() => hub.transition(
      { ...identity, role: 'kitchen' },
      { eventId: 'ad7c2e84-5d8a-4e3d-9c77-1a1c2f3b4d5e', localTicketId: UUID_A, expectedVersion: 1, status: 'ready', deviceId: 'waiter-tablet', createdAt: 3 },
    ), /stale_or_invalid_transition/);
  });

  it('allows only one competing kitchen status transition at a given version', async () => {
    const hub = new LocalKitchenHubService(new MemoryLocalKitchenRepository());
    await hub.publish(identity, { localTicketId: UUID_A, orderOperationId: UUID_B, order });
    const attempts = await Promise.allSettled([
      hub.transition(
        { ...identity, role: 'kitchen' },
        { eventId: UUID_C, localTicketId: UUID_A, expectedVersion: 1, status: 'preparing', deviceId: 'kds-1', createdAt: 2 },
      ),
      hub.transition(
        { ...identity, role: 'kitchen' },
        { eventId: 'ad7c2e84-5d8a-4e3d-9c77-1a1c2f3b4d5e', localTicketId: UUID_A, expectedVersion: 1, status: 'preparing', deviceId: 'kds-2', createdAt: 3 },
      ),
    ]);
    assert.equal(attempts.filter((result) => result.status === 'fulfilled').length, 1);
    assert.equal(attempts.filter((result) => result.status === 'rejected').length, 1);
    assert.equal((await hub.list({ ...identity, role: 'kitchen' }))[0].version, 2);
  });

  it('links a local ticket to the cloud order without creating a second local ticket', async () => {
    const hub = new LocalKitchenHubService(new MemoryLocalKitchenRepository());
    await hub.publish(identity, { localTicketId: UUID_A, orderOperationId: UUID_B, order });
    const reconciled = await hub.reconcile(identity, {
      localTicketId: UUID_A, orderOperationId: UUID_B, cloudOrderId: 'cloud-order-1',
      cloudTicketIds: ['cloud-ticket-kitchen', 'cloud-ticket-bar'],
    });
    assert.equal(reconciled.cloudOrderId, 'cloud-order-1');
    assert.deepEqual(reconciled.cloudTicketIds, ['cloud-ticket-kitchen', 'cloud-ticket-bar']);
    assert.equal((await hub.list({ ...identity, role: 'kitchen' })).length, 1);
  });

  it('persists a ticket locally through LAN failure and delivers it once hub returns', async () => {
    const store = new IndexedDbLocalKitchenStore(`local-kds-${crypto.randomUUID()}`);
    await store.open();
    let reachable = false;
    const service = new LocalKitchenHubService(new MemoryLocalKitchenRepository());
    const transport: LocalKitchenTransport = {
      async publish(input) {
        if (!reachable) throw new Error('LAN unavailable');
        return (await service.publish(identity, input)).ticket;
      },
      async transition(event) {
        if (!reachable) throw new Error('LAN unavailable');
        return (await service.transition({ ...identity, role: 'kitchen' }, event)).ticket;
      },
      async list() { if (!reachable) throw new Error('LAN unavailable'); return service.list({ ...identity, role: 'kitchen' }); },
      async reconcile(input) {
        if (!reachable) throw new Error('LAN unavailable');
        return service.reconcile(identity, input);
      },
    };
    let id = 0;
    const coordinator = new LocalKitchenCoordinator(
      { businessId: 'biz-1', outletId: 'outlet-1' }, 'waiter-tablet', store, transport,
      () => 500, () => [UUID_A, UUID_B, UUID_C][id++] ?? UUID_A,
    );
    const local = await coordinator.createDraft(UUID_B, order);
    assert.equal(local.delivery, 'pending_delivery');
    assert.equal((await store.list({ businessId: 'biz-1', outletId: 'outlet-1' })).length, 1);
    reachable = true;
    await coordinator.syncPending();
    const synced = await store.get({ businessId: 'biz-1', outletId: 'outlet-1' }, UUID_A);
    assert.equal(synced?.delivery, 'delivered');
    assert.equal((await service.list({ ...identity, role: 'kitchen' })).length, 1);
    store.close();
  });

  it('keeps local kitchen status events queued and replays them after LAN recovery', async () => {
    const store = new IndexedDbLocalKitchenStore(`local-kds-status-${crypto.randomUUID()}`);
    await store.open();
    let reachable = true;
    const service = new LocalKitchenHubService(new MemoryLocalKitchenRepository());
    const transport: LocalKitchenTransport = {
      async publish(input) { if (!reachable) throw new Error('LAN unavailable'); return (await service.publish(identity, input)).ticket; },
      async transition(event) { if (!reachable) throw new Error('LAN unavailable'); return (await service.transition({ ...identity, role: 'kitchen' }, event)).ticket; },
      async list() { return service.list({ ...identity, role: 'kitchen' }); },
      async reconcile(input) { return service.reconcile(identity, input); },
    };
    let id = 0;
    const coordinator = new LocalKitchenCoordinator(
      { businessId: 'biz-1', outletId: 'outlet-1' }, 'waiter-tablet', store, transport,
      () => 700, () => [UUID_A, UUID_B, UUID_C][id++] ?? UUID_A,
    );
    await coordinator.createDraft(UUID_B, order);
    reachable = false;
    const changed = await coordinator.changeStatus(UUID_A, 'preparing');
    assert.equal(changed.ticket.status, 'preparing');
    assert.equal(changed.pendingEvents.length, 1);
    reachable = true;
    await coordinator.syncPending();
    const synced = await store.get({ businessId: 'biz-1', outletId: 'outlet-1' }, UUID_A);
    assert.equal(synced?.pendingEvents.length, 0);
    assert.equal((await service.list({ ...identity, role: 'kitchen' }))[0].status, 'preparing');
    store.close();
  });
});
