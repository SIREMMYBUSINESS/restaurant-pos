import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, it } from 'node:test';
import { LocalKitchenHubService } from '../src/local-kitchen-hub';
import { createLocalKitchenHttpServer } from '../hub/http-server';
import { HubPairingService } from '../hub/pairing';
import { SqliteLocalKitchenRepository } from '../hub/sqlite-repository';

const fixture = JSON.parse(await readFile(new URL('./fixtures/local-hub-contract.json', import.meta.url), 'utf8')) as {
  contract: string; expectedStatus: Record<string, number>;
};
const ids = {
  ticket: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  operation: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  event: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  staleEvent: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
};
const order = {
  orderType: 'dine_in' as const, tableName: 'Table 4',
  lines: [{ itemId: 'jollof', name: 'Jollof rice', quantity: 2, station: 'hot-kitchen' }],
};
const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe('shared Node/Android local-hub HTTP contract', () => {
  it('executes pairing, device lifecycle, ticket events, reconciliation and idempotency fixtures', async () => {
    assert.equal(fixture.contract, 'restaurant-pos-local-hub-v1');
    const directory = await mkdtemp(join(tmpdir(), 'rpos-contract-'));
    directories.push(directory);
    const filename = join(directory, 'hub.sqlite');
    const repository = new SqliteLocalKitchenRepository(filename);
    const pairing = new HubPairingService(filename);
    const service = new LocalKitchenHubService(repository);
    const server = createLocalKitchenHttpServer(service, (token) => pairing.authenticate(token), { pairing });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const call = async (path: string, options: { method?: string; token?: string; body?: unknown } = {}) => {
      const response = await fetch(base + path, {
        method: options.method ?? 'GET',
        headers: {
          ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
          ...(options.body ? { 'content-type': 'application/json' } : {}),
        },
        ...(options.body ? { body: JSON.stringify(options.body) } : {}),
      });
      return { status: response.status, body: await response.json() as Record<string, any> };
    };
    try {
      assert.equal((await call('/health')).status, fixture.expectedStatus.health);
      const waiterCode = pairing.createPairingCode({ businessId: 'biz-a', outletId: 'outlet-a' }, 'waiter', 'Waiter POS');
      const waiterExchange = await call('/v1/pair/exchange', { method: 'POST', body: { pairingCode: waiterCode.code } });
      assert.equal(waiterExchange.status, fixture.expectedStatus.pairExchange);
      const waiterToken = waiterExchange.body.token as string;
      assert.equal(waiterExchange.body.device.role, 'waiter');
      assert.equal((await call('/v1/pair/exchange', { method: 'POST', body: { pairingCode: waiterCode.code } })).status,
        fixture.expectedStatus.pairReplayRejected);

      const kitchenCode = pairing.createPairingCode({ businessId: 'biz-a', outletId: 'outlet-a' }, 'kitchen', 'Kitchen Display');
      const kitchenExchange = await call('/v1/pair/exchange', { method: 'POST', body: { pairingCode: kitchenCode.code } });
      const kitchenToken = kitchenExchange.body.token as string;
      const ownerCode = pairing.createPairingCode({ businessId: 'biz-a', outletId: 'outlet-a' }, 'owner', 'Owner Console');
      const ownerExchange = await call('/v1/pair/exchange', { method: 'POST', body: { pairingCode: ownerCode.code } });
      const ownerToken = ownerExchange.body.token as string;

      const publishBody = { localTicketId: ids.ticket, orderOperationId: ids.operation, order };
      assert.equal((await call('/v1/kitchen/tickets', { method: 'POST', token: waiterToken, body: publishBody })).status,
        fixture.expectedStatus.ticketPublish);
      assert.equal((await call('/v1/kitchen/tickets', { method: 'POST', token: waiterToken, body: publishBody })).status,
        fixture.expectedStatus.ticketPublishReplay);
      assert.equal((await call('/v1/kitchen/tickets', { token: kitchenToken })).status, fixture.expectedStatus.ticketList);

      const transitionBody = { eventId: ids.event, expectedVersion: 1, status: 'preparing', createdAt: 100 };
      assert.equal((await call(`/v1/kitchen/tickets/${ids.ticket}/status`, { method: 'POST', token: kitchenToken, body: transitionBody })).status,
        fixture.expectedStatus.kitchenTransition);
      assert.equal((await call(`/v1/kitchen/tickets/${ids.ticket}/status`, { method: 'POST', token: kitchenToken, body: transitionBody })).body.replayed,
        true);
      assert.equal((await call(`/v1/kitchen/tickets/${ids.ticket}/status`, {
        method: 'POST', token: kitchenToken,
        body: { ...transitionBody, eventId: ids.staleEvent },
      })).status, fixture.expectedStatus.staleTransitionRejected);
      const history = await call(`/v1/kitchen/tickets/${ids.ticket}/events?after_version=0`, { token: kitchenToken });
      assert.equal(history.status, fixture.expectedStatus.eventHistory);
      assert.equal(history.body.events.length, 1);

      const reconciled = await call('/v1/kitchen/reconcile', {
        method: 'POST', token: waiterToken,
        body: { localTicketId: ids.ticket, orderOperationId: ids.operation, cloudOrderId: 'cloud-order-1', cloudTicketIds: ['cloud-ticket-1'] },
      });
      assert.equal(reconciled.status, fixture.expectedStatus.reconciliation);
      assert.equal(reconciled.body.ticket.cloudOrderId, 'cloud-order-1');

      const rotated = await call('/v1/devices/me/rotate', { method: 'POST', token: kitchenToken });
      assert.equal(rotated.status, fixture.expectedStatus.tokenRotation);
      const newKitchenToken = rotated.body.token as string;
      assert.equal((await call('/v1/kitchen/tickets', { token: kitchenToken })).status, fixture.expectedStatus.oldTokenRejected);
      assert.equal((await call('/v1/kitchen/tickets', { token: newKitchenToken })).status, fixture.expectedStatus.ticketList);

      const deviceId = waiterExchange.body.device.deviceId as string;
      assert.equal((await call(`/v1/devices/${deviceId}/revoke`, { method: 'POST', token: ownerToken })).status,
        fixture.expectedStatus.deviceRevocation);
      assert.equal((await call('/v1/kitchen/tickets', { token: waiterToken })).status, fixture.expectedStatus.revokedTokenRejected);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      repository.close();
      pairing.close();
    }
  });
});
