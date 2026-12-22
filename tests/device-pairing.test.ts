import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  DevicePairingClient, NativeDeviceCredentialStore,
  type NativeSecureStorageBridge, type StoredDeviceCredential,
} from '../client/device-pairing';

const token = 'a'.repeat(43);
const device = {
  deviceId: 'device-1', businessId: 'business-1', outletId: 'outlet-1',
  role: 'waiter' as const, deviceLabel: 'Front counter',
};
const credential: StoredDeviceCredential = {
  token, tokenType: 'Bearer', expiresAt: '2027-01-01T00:00:00.000Z', device,
};

class MemoryNativeVault implements NativeSecureStorageBridge {
  values = new Map<string, string>();
  async get(key: string) { return this.values.get(key) ?? null; }
  async set(key: string, value: string) { this.values.set(key, value); }
  async remove(key: string) { this.values.delete(key); }
}

describe('POS device pairing and secure credential storage', () => {
  it('stores and retrieves device tokens only through the injected native vault', async () => {
    const nativeVault = new MemoryNativeVault();
    const store = new NativeDeviceCredentialStore(nativeVault);
    await store.set(credential);
    assert.equal(nativeVault.values.size, 1);
    assert.deepEqual(await store.get(device.deviceId), credential);
    await store.remove(device.deviceId);
    assert.equal(await store.get(device.deviceId), null);
  });

  it('rejects corrupt or mismatched credential records', async () => {
    const nativeVault = new MemoryNativeVault();
    const store = new NativeDeviceCredentialStore(nativeVault);
    nativeVault.values.set('restaurant-pos.local-hub.device.device-1', JSON.stringify({
      ...credential, device: { ...device, deviceId: 'different-device' },
    }));
    await assert.rejects(() => store.get(device.deviceId), /secure_device_credential_invalid/);
    nativeVault.values.set('restaurant-pos.local-hub.device.device-1', '{');
    await assert.rejects(() => store.get(device.deviceId), /secure_device_credential_corrupt/);
  });

  it('exchanges the one-time code and persists the role-bound server response', async () => {
    const nativeVault = new MemoryNativeVault();
    const store = new NativeDeviceCredentialStore(nativeVault);
    let requestUrl = '';
    let requestBody: Record<string, unknown> = {};
    const client = new DevicePairingClient({
      hubUrl: 'https://pos-hub.example.test:4318',
      credentials: store,
      fetcher: (async (input: RequestInfo | URL, init?: RequestInit) => {
        requestUrl = String(input);
        requestBody = JSON.parse(String(init?.body));
        return new Response(JSON.stringify(credential), {
          status: 201, headers: { 'content-type': 'application/json' },
        });
      }) as typeof fetch,
    });
    const paired = await client.pair(token, 'Front counter');
    assert.equal(requestUrl, 'https://pos-hub.example.test:4318/v1/pair/exchange');
    assert.deepEqual(requestBody, { pairingCode: token, deviceLabel: 'Front counter' });
    assert.deepEqual(paired, device);
    assert.deepEqual(await store.get(device.deviceId), credential);
  });

  it('does not fall back to browser storage when native vault persistence fails', async () => {
    const brokenVault: NativeSecureStorageBridge = {
      async get() { return null; },
      async set() { throw new Error('keystore_locked'); },
      async remove() {},
    };
    const client = new DevicePairingClient({
      hubUrl: 'https://pos-hub.example.test',
      credentials: new NativeDeviceCredentialStore(brokenVault),
      fetcher: (async () => new Response(JSON.stringify(credential), { status: 201 })) as typeof fetch,
    });
    await assert.rejects(() => client.pair(token), /keystore_locked/);
  });

  it('requires HTTPS outside loopback and rejects malformed pairing codes', async () => {
    const store = new NativeDeviceCredentialStore(new MemoryNativeVault());
    assert.throws(() => new DevicePairingClient({ hubUrl: 'http://pos-hub.example.test', credentials: store }),
      /requires HTTPS/);
    const client = new DevicePairingClient({ hubUrl: 'https://pos-hub.example.test', credentials: store });
    await assert.rejects(() => client.pair('not-a-pairing-code'), /pairing code is invalid/);
  });
  it('persists validated cloud API address and business slug from the hub pairing response', async () => {
    const nativeVault = new MemoryNativeVault();
    const store = new NativeDeviceCredentialStore(nativeVault);
    const configured = { ...credential, cloudApiBaseUrl: 'https://pos-api.example.test', businessSlug: 'demo-restaurant' };
    const client = new DevicePairingClient({
      hubUrl: 'https://pos-hub.example.test',
      credentials: store,
      fetcher: (async () => new Response(JSON.stringify(configured), { status: 201 })) as typeof fetch,
    });
    await client.pair(token);
    assert.deepEqual(await store.get(device.deviceId), configured);
  });

  it('rejects insecure or malformed cloud configuration returned by a hub', async () => {
    const store = new NativeDeviceCredentialStore(new MemoryNativeVault());
    const insecure = { ...credential, cloudApiBaseUrl: 'http://pos-api.example.test', businessSlug: 'demo-restaurant' };
    const client = new DevicePairingClient({
      hubUrl: 'https://pos-hub.example.test',
      credentials: store,
      fetcher: (async () => new Response(JSON.stringify(insecure), { status: 201 })) as typeof fetch,
    });
    await assert.rejects(() => client.pair(token), /pairing_response_invalid/);
  });

});
