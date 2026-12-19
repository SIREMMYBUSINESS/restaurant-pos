import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, it } from 'node:test';
import { Hono } from 'hono';
import { registerOrderRoutes } from '../src/orders';
import type { AuthEnv } from '../src/auth';
import { IndexedDbOrderOutbox } from '../client/offline/order-outbox';
import {
  OFFLINE_ORDER_CAPTURE_ENABLED, OfflineSalesDisabledError, OrderSyncClient,
  OrderSyncScheduler, type SchedulerHost,
} from '../client/offline/order-sync-client';

const TOKEN = 'a'.repeat(64);
const scope = { businessId: 'biz-1', outletId: 'outlet-1', deviceId: 'device-1' };
const payload = {
  order_type: 'takeaway' as const,
  lines: [{ item_id: 'item-1', quantity: 2, modifiers: [] }],
};

class SqliteStatement {
  private values: unknown[] = [];
  constructor(private readonly db: DatabaseSync, private readonly sql: string) {}
  bind(...values: unknown[]) { this.values = values; return this; }
  async first<T>() { return (this.db.prepare(this.sql).get(...(this.values as never[])) ?? null) as T | null; }
  async all<T>() { return { results: this.db.prepare(this.sql).all(...(this.values as never[]) as never[]) as T[] }; }
  async run() {
    const result = this.db.prepare(this.sql).run(...(this.values as never[]));
    return { success: true, meta: { changes: Number(result.changes) } };
  }
}
class SqliteD1 {
  readonly raw = new DatabaseSync(':memory:');
  constructor() {
    this.raw.exec('PRAGMA foreign_keys=ON');
    for (const name of readdirSync(join(process.cwd(), 'migrations')).filter((file) => file.endsWith('.sql')).sort()) {
      this.raw.exec(readFileSync(join(process.cwd(), 'migrations', name), 'utf8'));
    }
  }
  prepare(sql: string) { return new SqliteStatement(this.raw, sql); }
  async batch(statements: SqliteStatement[]) {
    this.raw.exec('BEGIN IMMEDIATE');
    try {
      const results = [];
      for (const statement of statements) results.push(await statement.run());
      this.raw.exec('COMMIT');
      return results;
    } catch (error) {
      this.raw.exec('ROLLBACK');
      throw error;
    }
  }
  close() { this.raw.close(); }
}

function createServer() {
  const db = new SqliteD1();
  const raw = db.raw;
  const insert = (sql: string, values: unknown[]) => raw.prepare(sql).run(...(values as never[]));
  insert('INSERT INTO businesses (id,name,slug,country_code,market_pack_version) VALUES (?,?,?,?,?)',
    ['biz-1', 'Offline Test Restaurant', 'offline-test', 'GM', 'test-pack']);
  insert('INSERT INTO outlets (id,business_id,name,code,currency,currency_decimals,tax_mode,default_tax_rate_bps,tax_name) VALUES (?,?,?,?,?,?,?,?,?)',
    ['outlet-1', 'biz-1', 'Main', 'MAIN', 'GMD', 2, 'inclusive', 1500, 'VAT']);
  insert('INSERT INTO staff_users (id,business_id,display_name,role) VALUES (?,?,?,?)',
    ['staff-1', 'biz-1', 'Cashier', 'cashier']);
  insert('INSERT INTO staff_outlet_access (business_id,staff_user_id,outlet_id) VALUES (?,?,?)',
    ['biz-1', 'staff-1', 'outlet-1']);
  insert('INSERT INTO pos_devices (id,business_id,outlet_id,staff_user_id,device_label) VALUES (?,?,?,?,?)',
    ['device-1', 'biz-1', 'outlet-1', 'staff-1', 'Register']);
  const tokenHash = createHash('sha256').update(TOKEN).digest('hex');
  insert('INSERT INTO auth_sessions (id,business_id,staff_user_id,outlet_id,device_id,token_hash,expires_at) VALUES (?,?,?,?,?,?,?)',
    ['session-1', 'biz-1', 'staff-1', 'outlet-1', 'device-1', tokenHash, '2099-01-01T00:00:00.000Z']);
  insert('INSERT INTO menu_categories (id,business_id,name) VALUES (?,?,?)', ['cat-1', 'biz-1', 'Food']);
  insert('INSERT INTO menu_items (id,business_id,category_id,name,price_minor,tax_rate_bps,preparation_station) VALUES (?,?,?,?,?,?,?)',
    ['item-1', 'biz-1', 'cat-1', 'Jollof Rice', 1000, 0, 'kitchen']);
  const app = new Hono<AuthEnv>();
  registerOrderRoutes(app);
  return { db, app, env: { DB: db as unknown as D1Database } };
}

class FakeSchedulerHost implements SchedulerHost {
  isOnline = false;
  isVisible = true;
  listeners = new Map<string, Set<() => void>>();
  online() { return this.isOnline; }
  visible() { return this.isVisible; }
  addEventListener(type: 'online' | 'visibilitychange', listener: () => void) {
    const group = this.listeners.get(type) ?? new Set();
    group.add(listener); this.listeners.set(type, group);
  }
  removeEventListener(type: 'online' | 'visibilitychange', listener: () => void) {
    this.listeners.get(type)?.delete(listener);
  }
  setInterval(callback: () => void) { this.listeners.set('interval', new Set([callback])); return callback; }
  clearInterval(handle: unknown) { this.listeners.get('interval')?.delete(handle as () => void); }
  trigger(type: 'online' | 'visibilitychange') { for (const listener of this.listeners.get(type) ?? []) listener(); }
}

const databases: SqliteD1[] = [];
const outboxes: IndexedDbOrderOutbox[] = [];
let sequence = 0;
function makeOutbox() {
  const box = new IndexedDbOrderOutbox(`order-sync-e2e-${++sequence}`);
  outboxes.push(box);
  return box;
}
afterEach(() => {
  while (outboxes.length) outboxes.pop()!.close();
  while (databases.length) databases.pop()!.close();
});

describe('offline order client integration against the real order route and SQLite migrations', () => {
  it('keeps offline sales disabled and does not persist a new offline order', async () => {
    assert.equal(OFFLINE_ORDER_CAPTURE_ENABLED, false);
    const server = createServer(); databases.push(server.db);
    let online = false;
    const client = new OrderSyncClient({
      outbox: makeOutbox(), scope, endpoint: '/orders', getAccessToken: () => TOKEN,
      isOnline: () => online,
      fetcher: (async () => { throw new Error('must not send while offline'); }) as typeof fetch,
    });
    await client.open();
    await assert.rejects(client.submit(payload), OfflineSalesDisabledError);
    assert.deepEqual(await client.listOperations(), []);
    assert.equal(Number(server.db.raw.prepare('SELECT COUNT(*) AS n FROM orders').get()?.n), 0);
  });

  it('recovers a committed order after a lost response when the browser reconnects, without duplicating it', async () => {
    const server = createServer(); databases.push(server.db);
    let online = true;
    let requests = 0;
    const client = new OrderSyncClient({
      outbox: makeOutbox(), scope, endpoint: '/orders', getAccessToken: () => TOKEN,
      isOnline: () => online,
      fetcher: (async (input, init) => {
        requests++;
        const response = await server.app.request(String(input), init, server.env);
        if (requests === 1) {
          assert.equal(response.status, 201);
          // Simulate the server committing but the response being lost as the link drops.
          online = false;
          throw new TypeError('connection lost after server commit');
        }
        return response;
      }) as typeof fetch,
    });
    await client.open();
    const first = await client.submit(payload);
    assert.equal(first.state, 'sync_pending');
    assert.equal(first.operation.state, 'pending');
    assert.equal(Number(server.db.raw.prepare('SELECT COUNT(*) AS n FROM orders').get()?.n), 1);
    assert.equal(Number(server.db.raw.prepare('SELECT COUNT(*) AS n FROM kitchen_tickets').get()?.n), 1);

    const host = new FakeSchedulerHost();
    const scheduler = new OrderSyncScheduler(client, host, 50);
    scheduler.start();
    await scheduler.wake();
    assert.equal(requests, 1, 'scheduler must not send while offline');

    online = true;
    host.isOnline = true;
    host.trigger('online');
    for (let i = 0; i < 20; i++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      const rows = await client.listOperations();
      if (rows[0]?.state === 'succeeded') break;
    }
    scheduler.stop();

    const rows = await client.listOperations();
    assert.equal(requests, 2);
    assert.equal(rows[0].state, 'succeeded');
    const result = JSON.parse(rows[0].resultJson!) as { order_id: string; replayed: boolean };
    assert.equal(result.replayed, true);
    assert.ok(result.order_id);
    assert.equal(Number(server.db.raw.prepare('SELECT COUNT(*) AS n FROM orders').get()?.n), 1);
    assert.equal(Number(server.db.raw.prepare('SELECT COUNT(*) AS n FROM sync_operations').get()?.n), 1);
    assert.equal(Number(server.db.raw.prepare('SELECT COUNT(*) AS n FROM kitchen_tickets').get()?.n), 1);
  });

  it('blocks a payload conflict and never retries it automatically', async () => {
    const server = createServer(); databases.push(server.db);
    const box = makeOutbox();
    const client = new OrderSyncClient({
      outbox: box, scope, endpoint: '/orders', getAccessToken: () => TOKEN,
      isOnline: () => true,
      fetcher: (async (input, init) => {
        const body = JSON.parse(String(init?.body));
        const changed = { ...body, lines: [{ item_id: 'item-1', quantity: 3, modifiers: [] }] };
        return server.app.request(String(input), {
          ...init, body: JSON.stringify(changed),
        }, server.env);
      }) as typeof fetch,
    });
    await client.open();
    await box.enqueue(scope, payload, Date.now(), '123e4567-e89b-42d3-a456-426614174000');
    const claimed = await box.claimNext(scope, 'seed-worker');
    assert.ok(claimed);
    // Seed the server with the same operation ID but a different semantic payload.
    const response = await server.app.request('/orders', {
      method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ operation_id: claimed.operationId, ...payload, lines: [{ item_id: 'item-1', quantity: 1 }] }),
    }, server.env);
    assert.equal(response.status, 201);
    // The local operation is already leased by seed-worker; the sender cannot steal it.
    await box.recordFailure(scope, claimed.operationId, 'seed-worker', { status: 409, message: 'conflict' });
    const row = (await box.list(scope))[0];
    assert.equal(row.state, 'blocked');
    assert.equal(row.blockReason, 'conflict');
    assert.equal(await client.drainAvailable(), 0);
    assert.equal(Number(server.db.raw.prepare('SELECT COUNT(*) AS n FROM orders').get()?.n), 1);
  });
});
