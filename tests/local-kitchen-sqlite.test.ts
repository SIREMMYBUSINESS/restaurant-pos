import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import type { AddressInfo } from 'node:net';
import { LocalKitchenHubService, type HubIdentity, type LocalKitchenOrder } from '../src/local-kitchen-hub';
import { createLocalKitchenHttpServer } from '../hub/http-server';
import { SqliteLocalKitchenRepository } from '../hub/sqlite-repository';

const UUID_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const UUID_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const UUID_C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const UUID_D = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const identity: HubIdentity = {
  businessId: 'biz-a', outletId: 'outlet-a', deviceId: 'waiter-device', role: 'waiter',
};
const order: LocalKitchenOrder = {
  orderType: 'dine_in',
  tableName: 'Table 4',
  lines: [{ itemId: 'item-a', name: 'Jollof rice', quantity: 2, station: 'hot-kitchen' }],
};
const directories: string[] = [];

async function temporaryDatabase(): Promise<{ directory: string; filename: string }> {
  const directory = await mkdtemp(join(tmpdir(), 'restaurant-pos-hub-'));
  directories.push(directory);
  return { directory, filename: join(directory, 'hub.sqlite') };
}

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe('durable SQLite local kitchen repository', () => {
  it('persists tickets and status events across close/reopen', async () => {
    const { filename } = await temporaryDatabase();
    const first = new SqliteLocalKitchenRepository(filename);
    const service = new LocalKitchenHubService(first, () => 100);
    await service.publish(identity, { localTicketId: UUID_A, orderOperationId: UUID_B, order });
    await service.transition({ ...identity, role: 'kitchen', deviceId: 'kitchen-device' }, {
      eventId: UUID_C, localTicketId: UUID_A, expectedVersion: 1,
      status: 'preparing', deviceId: 'untrusted-request-device', createdAt: 110,
    });
    first.close();

    const reopened = new SqliteLocalKitchenRepository(filename);
    const recovered = await new LocalKitchenHubService(reopened).list({ ...identity, role: 'kitchen' });
    assert.equal(recovered.length, 1);
    assert.equal(recovered[0].status, 'preparing');
    assert.equal(recovered[0].version, 2);
    assert.equal(recovered[0].sourceDeviceId, 'waiter-device');
    assert.equal((await reopened.getEvent(identity, UUID_C))?.deviceId, 'kitchen-device');
    reopened.close();
  });

  it('atomically rejects stale concurrent status updates and isolates outlets', async () => {
    const { filename } = await temporaryDatabase();
    const repository = new SqliteLocalKitchenRepository(filename);
    const service = new LocalKitchenHubService(repository, () => 200);
    await service.publish(identity, { localTicketId: UUID_A, orderOperationId: UUID_B, order });
    const kitchen = { ...identity, role: 'kitchen' as const };
    const outcomes = await Promise.allSettled([
      service.transition(kitchen, {
        eventId: UUID_C, localTicketId: UUID_A, expectedVersion: 1,
        status: 'preparing', deviceId: kitchen.deviceId, createdAt: 201,
      }),
      service.transition(kitchen, {
        eventId: UUID_D, localTicketId: UUID_A, expectedVersion: 1,
        status: 'preparing', deviceId: kitchen.deviceId, createdAt: 202,
      }),
    ]);
    assert.equal(outcomes.filter((outcome) => outcome.status === 'fulfilled').length, 1);
    assert.equal(outcomes.filter((outcome) => outcome.status === 'rejected').length, 1);
    assert.equal((await service.list(kitchen))[0].version, 2);
    assert.equal(await repository.getTicket({ businessId: 'biz-b', outletId: 'outlet-a' }, UUID_A), null);
    repository.close();
  });

  it('serves authenticated LAN routes and never trusts device identity from request JSON', async () => {
    const { filename } = await temporaryDatabase();
    const repository = new SqliteLocalKitchenRepository(filename);
    const service = new LocalKitchenHubService(repository, () => 300);
    const server = createLocalKitchenHttpServer(service, (token) => token === 'x'.repeat(48) ? identity : null);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;
    try {
      const denied = await fetch(`${base}/v1/kitchen/tickets`);
      assert.equal(denied.status, 401);
      const response = await fetch(`${base}/v1/kitchen/tickets`, {
        method: 'POST',
        headers: { authorization: `Bearer ${'x'.repeat(48)}`, 'content-type': 'application/json' },
        body: JSON.stringify({ localTicketId: UUID_A, orderOperationId: UUID_B, order }),
      });
      assert.equal(response.status, 201);
      const result = await response.json() as { ticket: { sourceDeviceId: string } };
      assert.equal(result.ticket.sourceDeviceId, identity.deviceId);
      const listing = await fetch(`${base}/v1/kitchen/tickets`, {
        headers: { authorization: `Bearer ${'x'.repeat(48)}` },
      });
      assert.equal(listing.status, 200);
      assert.equal(((await listing.json()) as { tickets: unknown[] }).tickets.length, 1);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      repository.close();
    }
  });
});
