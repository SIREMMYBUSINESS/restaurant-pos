import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { loginPosStaff } from '../client/pos-session';

describe('POS authenticated staff session bootstrap', () => {
  it('verifies server-issued session identity and outlet scope', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input);
      calls.push({ url, init });
      if (url.endsWith('/auth/pin')) {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        assert.equal(body.pin, '123456');
        return Response.json({
          token: 'a'.repeat(64), token_type: 'Bearer',
          expires_at: '2030-01-01T00:00:00.000Z', device_id: 'device-1',
        });
      }
      assert.equal(url, 'https://api.example.test/auth/me');
      assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer ' + 'a'.repeat(64));
      return Response.json({
        business_id: 'business-1', outlet_id: 'outlet-1', device_id: 'device-1',
        staff: { id: 'staff-1', display_name: 'Waiter One', role: 'waiter' },
      });
    };
    const session = await loginPosStaff({
      apiBaseUrl: 'https://api.example.test/', businessSlug: 'sample-shop',
      staffUserId: 'staff-1', outletId: 'outlet-1', pin: '123456',
      deviceLabel: 'Front counter', fetcher,
    });
    assert.equal(session.businessId, 'business-1');
    assert.equal(session.outletId, 'outlet-1');
    assert.equal(session.deviceId, 'device-1');
    assert.equal(session.role, 'waiter');
    assert.equal(calls.length, 2);
  });

  it('rejects a server session whose verified outlet differs from the requested outlet', async () => {
    const fetcher: typeof fetch = async (input) => String(input).endsWith('/auth/pin')
      ? Response.json({ token: 'b'.repeat(64), expires_at: '2030-01-01T00:00:00.000Z', device_id: 'device-1' })
      : Response.json({
          business_id: 'business-1', outlet_id: 'other-outlet', device_id: 'device-1',
          staff: { id: 'staff-1', display_name: 'Waiter One', role: 'waiter' },
        });
    await assert.rejects(loginPosStaff({
      apiBaseUrl: 'https://api.example.test', businessSlug: 'sample-shop',
      staffUserId: 'staff-1', outletId: 'outlet-1', pin: '123456', deviceLabel: 'Counter', fetcher,
    }), /scope could not be verified/);
  });

  it('refuses insecure non-loopback API URLs before sending credentials', async () => {
    let called = false;
    const fetcher: typeof fetch = async () => { called = true; return Response.json({}); };
    await assert.rejects(loginPosStaff({
      apiBaseUrl: 'http://api.example.test', businessSlug: 'sample-shop',
      staffUserId: 'staff-1', outletId: 'outlet-1', pin: '123456', deviceLabel: 'Counter', fetcher,
    }), /HTTPS/);
    assert.equal(called, false);
  });
});
