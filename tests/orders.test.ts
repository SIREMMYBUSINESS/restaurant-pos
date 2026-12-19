import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { registerOrderRoutes } from '../src/orders';
import type { AuthEnv } from '../src/auth';

function appWithPrincipal(role: 'owner' | 'manager' | 'cashier' | 'waiter' | 'kitchen' | null) {
  const db = {
    prepare() {
      return {
        bind() {
          return {
            async first() {
              if (!role) return null;
              return {
                session_id: 'session-1', business_id: 'business-1', staff_user_id: 'staff-1',
                outlet_id: 'outlet-1', device_id: 'device-1', role, display_name: 'Staff',
              };
            },
            async run() { return { success: true, meta: { changes: 0 } }; },
            async all() { return { results: [] }; },
          };
        },
      };
    },
    async batch() { return []; },
  };
  const app = new Hono<AuthEnv>();
  registerOrderRoutes(app);
  return { app, env: { DB: db as unknown as D1Database } };
}

describe('transactional order API authorization and validation', () => {
  it('rejects requests without a valid staff session', async () => {
    const fixture = appWithPrincipal(null);
    const response = await fixture.app.request('/orders', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    }, fixture.env);
    assert.equal(response.status, 401);
  });

  it('does not allow kitchen staff to create orders', async () => {
    const fixture = appWithPrincipal('kitchen');
    const response = await fixture.app.request('/orders', {
      method: 'POST', headers: { authorization: `Bearer ${'a'.repeat(64)}`, 'content-type': 'application/json' },
      body: '{}',
    }, fixture.env);
    assert.equal(response.status, 403);
  });
  it('rejects 99 order lines before exceeding the item lookup binding limit', async () => {
    const fixture = appWithPrincipal('cashier');
    const response = await fixture.app.request('/orders', {
      method: 'POST',
      headers: { authorization: `Bearer ${'a'.repeat(64)}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        operation_id: '7d7c2e84-5d8a-4e3d-9c77-1a1c2f3b4d5e',
        order_type: 'takeaway',
        lines: Array.from({ length: 99 }, (_, index) => ({
          item_id: `item-${index}`, quantity: 1,
        })),
      }),
    }, fixture.env);
    assert.equal(response.status, 400);
  });

  it('rejects more than 99 distinct modifier options before the modifier lookup', async () => {
    const fixture = appWithPrincipal('cashier');
    const modifiers = Array.from({ length: 100 }, (_, index) => `modifier-${index}`);
    const response = await fixture.app.request('/orders', {
      method: 'POST',
      headers: { authorization: `Bearer ${'a'.repeat(64)}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        operation_id: '7d7c2e84-5d8a-4e3d-9c77-1a1c2f3b4d5e',
        order_type: 'takeaway',
        lines: Array.from({ length: 4 }, (_, index) => ({
          item_id: 'item-shared', quantity: 1,
          modifiers: modifiers.slice(index * 25, (index + 1) * 25),
        })),
      }),
    }, fixture.env);
    assert.equal(response.status, 400);
  });

  it('rejects malformed operation identifiers before any write', async () => {
    const fixture = appWithPrincipal('cashier');
    const response = await fixture.app.request('/orders', {
      method: 'POST',
      headers: { authorization: `Bearer ${'a'.repeat(64)}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        operation_id: 'not-a-uuid', order_type: 'takeaway',
        lines: [{ item_id: 'item-1', quantity: 1 }],
      }),
    }, fixture.env);
    assert.equal(response.status, 400);
  });
});
