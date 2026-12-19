import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import type { AddressInfo } from 'node:net';
import { LocalKitchenHubService } from '../src/local-kitchen-hub';
import { createLocalKitchenHttpServer } from '../hub/http-server';
import { HubPairingService } from '../hub/pairing';
import { SqliteLocalKitchenRepository } from '../hub/sqlite-repository';

const directories: string[] = [];
async function temporaryDatabase(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'restaurant-pos-pairing-'));
  directories.push(directory);
  return join(directory, 'hub.sqlite');
}
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe('local hub secure device pairing', () => {
  it('exchanges a short-lived one-time code for a scoped role-bound token and rotates it', async () => {
    const filename = await temporaryDatabase();
    let now = Date.parse('2026-12-19T12:00:00.000Z');
    const pairing = new HubPairingService(filename, () => now);
    try {
      const code = pairing.createPairingCode(
        { businessId: 'biz-a', outletId: 'outlet-a' }, 'kitchen', 'Kitchen Display',
      );
      assert.equal(code.code.length, 43);
      assert.equal(code.role, 'kitchen');
      const paired = pairing.exchange(code.code, 'Kitchen Display 1');
      assert.equal(paired.device.role, 'kitchen');
      assert.equal(paired.device.businessId, 'biz-a');
      assert.equal(paired.device.outletId, 'outlet-a');
      assert.equal(paired.device.deviceLabel, 'Kitchen Display 1');
      assert.deepEqual(pairing.authenticate(paired.token), {
        businessId: 'biz-a', outletId: 'outlet-a', deviceId: paired.device.deviceId, role: 'kitchen',
      });
      assert.throws(() => pairing.exchange(code.code), /invalid_pairing_code/);

      const rotated = pairing.rotate(paired.token);
      assert.equal(pairing.authenticate(paired.token), null);
      assert.equal(pairing.authenticate(rotated.token)?.deviceId, paired.device.deviceId);
      assert.equal(rotated.device.role, 'kitchen');
    } finally {
      pairing.close();
    }
  });

  it('rejects expired pairing codes and revokes every token for a device', async () => {
    const filename = await temporaryDatabase();
    let now = Date.parse('2026-12-19T12:00:00.000Z');
    const pairing = new HubPairingService(filename, () => now, 60_000);
    try {
      const expired = pairing.createPairingCode(
        { businessId: 'biz-a', outletId: 'outlet-a' }, 'waiter', 'Waiter POS',
      );
      now += 60_001;
      assert.throws(() => pairing.exchange(expired.code), /invalid_pairing_code/);

      const kitchenCode = pairing.createPairingCode(
        { businessId: 'biz-a', outletId: 'outlet-a' }, 'kitchen', 'Kitchen Display',
      );
      const kitchen = pairing.exchange(kitchenCode.code);
      const ownerCode = pairing.createPairingCode(
        { businessId: 'biz-a', outletId: 'outlet-a' }, 'owner', 'Manager Console',
      );
      const owner = pairing.exchange(ownerCode.code);
      const actor = pairing.authenticate(owner.token)!;
      pairing.revokeDevice(actor, kitchen.device.deviceId);
      assert.equal(pairing.authenticate(kitchen.token), null);
      assert.equal(pairing.authenticate(owner.token)?.role, 'owner');
    } finally {
      pairing.close();
    }
  });

  it('prevents a device from revoking another outlet and enforces role authorization', async () => {
    const filename = await temporaryDatabase();
    const pairing = new HubPairingService(filename);
    try {
      const managerCode = pairing.createPairingCode(
        { businessId: 'biz-a', outletId: 'outlet-a' }, 'manager', 'Outlet Manager',
      );
      const manager = pairing.authenticate(pairing.exchange(managerCode.code).token)!;
      const otherCode = pairing.createPairingCode(
        { businessId: 'biz-a', outletId: 'outlet-b' }, 'kitchen', 'Other Kitchen',
      );
      const other = pairing.exchange(otherCode.code);
      assert.throws(() => pairing.revokeDevice(manager, other.device.deviceId), /device_not_found/);
      const peerManagerCode = pairing.createPairingCode(
        { businessId: 'biz-a', outletId: 'outlet-a' }, 'manager', 'Peer Manager',
      );
      const peerManager = pairing.exchange(peerManagerCode.code);
      assert.throws(() => pairing.revokeDevice(manager, peerManager.device.deviceId), /role_forbidden/);
      assert.throws(() => pairing.revokeDevice({
        ...manager, role: 'waiter',
      }, other.device.deviceId), /role_forbidden/);
      assert.ok(pairing.authenticate(other.token));
      assert.ok(pairing.authenticate(peerManager.token));
    } finally {
      pairing.close();
    }
  });

  it('exposes one-time pairing and token rotation over authenticated HTTP routes', async () => {
    const filename = await temporaryDatabase();
    const repository = new SqliteLocalKitchenRepository(filename);
    const pairing = new HubPairingService(filename);
    const service = new LocalKitchenHubService(repository);
    const code = pairing.createPairingCode(
      { businessId: 'biz-a', outletId: 'outlet-a' }, 'waiter', 'Waiter POS',
    );
    const server = createLocalKitchenHttpServer(
      service, (token) => pairing.authenticate(token), { pairing },
    );
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;
    try {
      const exchange = await fetch(`${base}/v1/pair/exchange`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ pairingCode: code.code, role: 'owner', businessId: 'attacker-scope' }),
      });
      assert.equal(exchange.status, 201);
      const paired = await exchange.json() as { token: string; device: { role: string; businessId: string } };
      assert.equal(paired.device.role, 'waiter');
      assert.equal(paired.device.businessId, 'biz-a');

      const rotatedResponse = await fetch(`${base}/v1/devices/me/rotate`, {
        method: 'POST', headers: { authorization: `Bearer ${paired.token}` },
      });
      assert.equal(rotatedResponse.status, 200);
      const rotated = await rotatedResponse.json() as { token: string };
      const oldTokenResponse = await fetch(`${base}/v1/kitchen/tickets`, {
        headers: { authorization: `Bearer ${paired.token}` },
      });
      assert.equal(oldTokenResponse.status, 401);
      const newTokenResponse = await fetch(`${base}/v1/kitchen/tickets`, {
        headers: { authorization: `Bearer ${rotated.token}` },
      });
      assert.equal(newTokenResponse.status, 200);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      repository.close();
      pairing.close();
    }
  });
});
