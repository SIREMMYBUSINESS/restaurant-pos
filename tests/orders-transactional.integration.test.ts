import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, it } from 'node:test';
import { Hono } from 'hono';
import { registerOrderRoutes } from '../src/orders';
import { registerKdsRoutes } from '../src/kds';
import { IndexedDbOrderOutbox, type OrderScope } from '../client/offline/order-outbox';
import { OrderSyncCoordinator, type OrderSyncRuntime } from '../client/offline/order-sync';
import { IndexedDbLocalKitchenStore, LocalKitchenCoordinator, type LocalKitchenTransport } from '../client/offline/local-kitchen';
import { PosOrderKitchenHost, createCloudKdsStatusReconciler, createCloudKdsTicketResolver } from '../client/offline/pos-order-kitchen-host';
import { LocalKitchenHubService, MemoryLocalKitchenRepository, type LocalKitchenOrder } from '../src/local-kitchen-hub';
import type { AuthEnv } from '../src/auth';

// Run the real D1 SQL migrations against Node's SQLite engine, then expose the
// small D1 surface used by the Worker. batch() deliberately wraps every
// statement in one SQLite transaction so rollback/idempotency tests exercise
// real constraints and trigger behavior rather than a SQL-pattern mock.
class SqliteD1Statement {
  private values: unknown[] = [];
  constructor(private readonly db: DatabaseSync, private readonly sql: string) {}
  bind(...values: unknown[]) { this.values = values; return this; }
  async first<T>() {
    const row = this.db.prepare(this.sql).get(...(this.values as never[]));
    return (row ?? null) as T | null;
  }
  async all<T>() {
    const results = this.db.prepare(this.sql).all(...(this.values as never[]));
    return { results: results as T[] };
  }
  async run() {
    const result = this.db.prepare(this.sql).run(...(this.values as never[]));
    return { success: true, meta: { changes: Number(result.changes) } };
  }
}

class SqliteD1 {
  readonly raw = new DatabaseSync(':memory:');
  constructor() {
    this.raw.exec('PRAGMA foreign_keys = ON');
    const root = process.cwd();
    const migrations = readdirSync(join(root, 'migrations')).filter((name) => name.endsWith('.sql')).sort();
    for (const migration of migrations) {
      this.raw.exec(readFileSync(join(root, 'migrations', migration), 'utf8'));
    }
  }
  prepare(sql: string) { return new SqliteD1Statement(this.raw, sql); }
  async batch(statements: SqliteD1Statement[]) {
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

const fixtures: SqliteD1[] = [];
const TOKEN = 'a'.repeat(64);
const OPERATION_ID = '7d7c2e84-5d8a-4e3d-9c77-1a1c2f3b4d5e';

function fixture(options: { taxMode?: 'inclusive' | 'exclusive'; taxRate?: number; serviceChargeBps?: number; serviceChargeTaxable?: number } = {}) {
  const db = new SqliteD1();
  fixtures.push(db);
  const raw = db.raw;
  const insert = (sql: string, values: unknown[]) => raw.prepare(sql).run(...(values as never[]));
  insert('INSERT INTO businesses (id,name,slug,country_code,market_pack_version) VALUES (?,?,?,?,?)',
    ['biz-1', 'Test Restaurant', 'test-restaurant', 'GM', 'test-pack']);
  insert('INSERT INTO outlets (id,business_id,name,code,currency,currency_decimals,tax_mode,default_tax_rate_bps,tax_name,service_charge_bps,service_charge_taxable) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
    ['outlet-1', 'biz-1', 'Main', 'MAIN', 'GMD', 2, options.taxMode ?? 'inclusive', options.taxRate ?? 1500, 'VAT', options.serviceChargeBps ?? 0, options.serviceChargeTaxable ?? 1]);
  insert('INSERT INTO outlets (id,business_id,name,code,currency) VALUES (?,?,?,?,?)',
    ['outlet-2', 'biz-1', 'Second', 'SECOND', 'GMD']);
  insert('INSERT INTO staff_users (id,business_id,display_name,role) VALUES (?,?,?,?)',
    ['staff-1', 'biz-1', 'Cashier One', 'cashier']);
  insert('INSERT INTO staff_outlet_access (business_id,staff_user_id,outlet_id) VALUES (?,?,?)',
    ['biz-1', 'staff-1', 'outlet-1']);
  insert('INSERT INTO pos_devices (id,business_id,outlet_id,staff_user_id,device_label) VALUES (?,?,?,?,?)',
    ['device-1', 'biz-1', 'outlet-1', 'staff-1', 'Register 1']);
  const tokenHash = createHash('sha256').update(TOKEN).digest('hex');
  insert('INSERT INTO auth_sessions (id,business_id,staff_user_id,outlet_id,device_id,token_hash,expires_at) VALUES (?,?,?,?,?,?,?)',
    ['session-1', 'biz-1', 'staff-1', 'outlet-1', 'device-1', tokenHash, '2099-01-01T00:00:00.000Z']);
  insert('INSERT INTO menu_categories (id,business_id,name) VALUES (?,?,?)',
    ['category-1', 'biz-1', 'Food']);
  insert('INSERT INTO menu_items (id,business_id,category_id,name,sku,price_minor,tax_rate_bps,preparation_station) VALUES (?,?,?,?,?,?,?,?)',
    ['item-kitchen', 'biz-1', 'category-1', 'Jollof Rice', 'JR-1', 1000, 0, 'kitchen']);
  insert('INSERT INTO menu_items (id,business_id,category_id,name,sku,price_minor,tax_rate_bps,preparation_station) VALUES (?,?,?,?,?,?,?,?)',
    ['item-bar', 'biz-1', 'category-1', 'Fresh Juice', 'FJ-1', 500, 0, 'bar']);
  insert('INSERT INTO dining_tables (id,business_id,outlet_id,name) VALUES (?,?,?,?)',
    ['table-2', 'biz-1', 'outlet-2', 'Table 2']);
  insert('INSERT INTO modifier_groups (id,business_id,name,min_select,max_select,required) VALUES (?,?,?,?,?,?)',
    ['group-1', 'biz-1', 'Extras', 0, 2, 0]);
  insert('INSERT INTO modifier_options (id,business_id,group_id,name,price_delta_minor) VALUES (?,?,?,?,?)',
    ['option-1', 'biz-1', 'group-1', 'Extra Chicken', 200]);
  insert('INSERT INTO item_modifier_groups (business_id,item_id,modifier_group_id) VALUES (?,?,?)',
    ['biz-1', 'item-kitchen', 'group-1']);
  const app = new Hono<AuthEnv>();
  registerOrderRoutes(app);
  registerKdsRoutes(app);
  return { db, app, env: { DB: db as unknown as D1Database } };
}

function orderBody(overrides: Record<string, unknown> = {}) {
  return {
    operation_id: OPERATION_ID,
    order_type: 'takeaway',
    lines: [
      { item_id: 'item-kitchen', quantity: 1, modifiers: ['option-1'] },
      { item_id: 'item-bar', quantity: 2 },
    ],
    ...overrides,
  };
}

async function submit(f: ReturnType<typeof fixture>, body: Record<string, unknown> = orderBody()) {
  return f.app.request('/orders', {
    method: 'POST',
    headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }, f.env);
}

afterEach(() => {
  while (fixtures.length) fixtures.pop()!.close();


});

describe('transactional order creation against migrated SQLite schema', () => {
  it('persists the order, snapshots, tax breakdown, audit row and one kitchen ticket per station', async () => {
    const f = fixture();
    const response = await submit(f);
    assert.equal(response.status, 201);
    const result = await response.json() as { order_id: string; total_minor: number; replayed: boolean };
    assert.equal(result.replayed, false);
    assert.equal(result.total_minor, 2200); // 1000 + 200 modifier + 2 * 500, inclusive VAT.
    assert.equal(Number(f.db.raw.prepare('SELECT COUNT(*) AS n FROM orders').get()?.n), 1);
    assert.equal(Number(f.db.raw.prepare('SELECT COUNT(*) AS n FROM order_lines').get()?.n), 2);
    assert.equal(Number(f.db.raw.prepare('SELECT COUNT(*) AS n FROM order_line_modifiers').get()?.n), 1);
    assert.equal(Number(f.db.raw.prepare('SELECT COUNT(*) AS n FROM kitchen_tickets').get()?.n), 2);
    assert.equal(Number(f.db.raw.prepare('SELECT COUNT(*) AS n FROM kitchen_ticket_lines').get()?.n), 2);
    assert.equal(Number(f.db.raw.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE event_type='order.created'").get()?.n), 1);
    assert.equal(Number(f.db.raw.prepare('SELECT COUNT(*) AS n FROM order_taxes').get()?.n), 1);
    const ticketStations = f.db.raw.prepare('SELECT station FROM kitchen_tickets ORDER BY station').all().map((r: any) => r.station);
    assert.deepEqual(ticketStations, ['bar', 'kitchen']);
    const snapshots = f.db.raw.prepare('SELECT tax_rate_bps,tax_name_snapshot FROM order_lines ORDER BY item_id').all() as Array<{tax_rate_bps:number;tax_name_snapshot:string}>;
    assert.ok(snapshots.every((row) => row.tax_rate_bps === 1500 && row.tax_name_snapshot === 'VAT'));
  });

  it('replays the exact same operation once and rejects a changed payload', async () => {
    const f = fixture();
    const first = await submit(f);
    assert.equal(first.status, 201);
    const replay = await submit(f);
    assert.equal(replay.status, 200);
    assert.equal((await replay.json() as { replayed: boolean }).replayed, true);
    const changed = await submit(f, orderBody({ lines: [{ item_id: 'item-kitchen', quantity: 2, modifiers: ['option-1'] }] }));
    assert.equal(changed.status, 409);
    assert.equal(Number(f.db.raw.prepare('SELECT COUNT(*) AS n FROM orders').get()?.n), 1);
    assert.equal(Number(f.db.raw.prepare('SELECT COUNT(*) AS n FROM kitchen_tickets').get()?.n), 2);
  });

  it('allows concurrent identical submissions to create exactly one order and replay the winner', async () => {
    const f = fixture();
    const responses = await Promise.all([submit(f), submit(f)]);
    assert.deepEqual(responses.map((r) => r.status).sort(), [200, 201]);
    const bodies = await Promise.all(responses.map((r) => r.json() as Promise<{ replayed: boolean }>));
    assert.equal(bodies.filter((body) => body.replayed).length, 1);
    assert.equal(Number(f.db.raw.prepare('SELECT COUNT(*) AS n FROM orders').get()?.n), 1);
    assert.equal(Number(f.db.raw.prepare('SELECT COUNT(*) AS n FROM sync_operations').get()?.n), 1);
    assert.equal(Number(f.db.raw.prepare('SELECT COUNT(*) AS n FROM kitchen_tickets').get()?.n), 2);
  });

  it('rolls back sync ledger, order, lines, tickets and audit when a kitchen write fails', async () => {
    const f = fixture();
    f.db.raw.exec(`CREATE TRIGGER test_fail_kitchen_ticket_line
      BEFORE INSERT ON kitchen_ticket_lines
      BEGIN SELECT RAISE(ABORT, 'simulated kitchen persistence failure'); END`);
    const response = await submit(f);
    assert.equal(response.status, 409);
    for (const table of ['sync_operations', 'orders', 'order_lines', 'kitchen_tickets', 'kitchen_ticket_lines']) {
      assert.equal(Number(f.db.raw.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n), 0, `${table} must roll back`);
    }
    assert.equal(Number(f.db.raw.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE event_type='order.created'").get()?.n), 0);
  });

  it('rejects a table belonging to another outlet', async () => {
    const f = fixture();
    const response = await submit(f, orderBody({ order_type: 'dine_in', dining_table_id: 'table-2' }));
    assert.equal(response.status, 422);
    assert.equal(Number(f.db.raw.prepare('SELECT COUNT(*) AS n FROM orders').get()?.n), 0);
  });

  it('rejects modifiers not associated with the selected item and required groups with no selection', async () => {
    const f = fixture();
    f.db.raw.prepare('INSERT INTO modifier_groups (id,business_id,name,min_select,max_select,required) VALUES (?,?,?,?,?,?)')
      .run('group-unlinked', 'biz-1', 'Unlinked', 0, 1, 0);
    f.db.raw.prepare('INSERT INTO modifier_options (id,business_id,group_id,name) VALUES (?,?,?,?)')
      .run('option-unlinked', 'biz-1', 'group-unlinked', 'Not linked');
    const unlinked = await submit(f, orderBody({ lines: [{ item_id: 'item-kitchen', quantity: 1, modifiers: ['option-unlinked'] }] }));
    assert.equal(unlinked.status, 422);

    f.db.raw.prepare('UPDATE modifier_groups SET min_select=1,required=1 WHERE business_id=? AND id=?')
      .run('biz-1', 'group-1');
    const missing = await submit(f, orderBody({ lines: [{ item_id: 'item-kitchen', quantity: 1 }] }));
    assert.equal(missing.status, 422);
    assert.equal(Number(f.db.raw.prepare('SELECT COUNT(*) AS n FROM orders').get()?.n), 0);
  });

  it('preserves an explicit zero-rate item override instead of inheriting outlet VAT', async () => {
    const f = fixture();
    f.db.raw.prepare('UPDATE menu_items SET tax_rate_override_bps=0 WHERE business_id=? AND id=?')
      .run('biz-1', 'item-kitchen');
    const response = await submit(f, orderBody({ lines: [{ item_id: 'item-kitchen', quantity: 1 }] }));
    assert.equal(response.status, 201);
    const line = f.db.raw.prepare('SELECT tax_rate_bps FROM order_lines').get() as { tax_rate_bps: number };
    assert.equal(line.tax_rate_bps, 0);
  });

  it('includes taxable service charge in the VAT group and preserves exact minor-unit totals', async () => {
    const f = fixture({ serviceChargeBps: 1000, serviceChargeTaxable: 1 });
    const response = await submit(f, orderBody({ lines: [{ item_id: 'item-kitchen', quantity: 1 }] }));
    assert.equal(response.status, 201);
    const result = await response.json() as { subtotal_minor: number; service_charge_minor: number; tax_minor: number; total_minor: number };
    assert.equal(result.subtotal_minor, 1000);
    assert.equal(result.service_charge_minor, 100);
    assert.equal(result.tax_minor, 143);
    assert.equal(result.total_minor, 1100);
    const tax = f.db.raw.prepare('SELECT taxable_net_minor,tax_minor,rate_bps FROM order_taxes').get() as { taxable_net_minor: number; tax_minor: number; rate_bps: number };
    assert.equal(tax.taxable_net_minor, 957);
    assert.equal(tax.tax_minor, 143);
    assert.equal(tax.rate_bps, 1500);
  });

  it('keeps an offline draft out of sales and KDS, then replays once and records collected cash after reconnect', async () => {
    const f = fixture();
    const scope: OrderScope = { businessId: 'biz-1', outletId: 'outlet-1', deviceId: 'device-1' };
    const outbox = new IndexedDbOrderOutbox(`offline-e2e-${crypto.randomUUID()}`);
    let online = false;
    let fakeNow = 10_000;
    const onlineListeners = new Set<() => void>();
    const offlineListeners = new Set<() => void>();
    const runtime: OrderSyncRuntime = {
      isOnline: () => online,
      onOnline: (callback) => { onlineListeners.add(callback); return () => onlineListeners.delete(callback); },
      onOffline: (callback) => { offlineListeners.add(callback); return () => offlineListeners.delete(callback); },
      setTimer: (callback, delayMs) => setTimeout(callback, delayMs),
      clearTimer: (timer) => clearTimeout(timer),
    };
    let orderRequests = 0;
    let loseFirstOrderResponse = true;
    const coordinator = new OrderSyncCoordinator({
      outbox, scope, apiBaseUrl: 'https://pos.test',
      getAccessToken: () => TOKEN,
      now: () => fakeNow,
      runtime,
      fetcher: async (input, init) => {
        const url = new URL(String(input));
        const response = await f.app.request(url.pathname, init, f.env);
        if (url.pathname === '/orders') {
          orderRequests++;
          if (loseFirstOrderResponse) {
            loseFirstOrderResponse = false;
            throw new Error('simulated connection loss after server commit');
          }
        }
        return response;
      },
    });
    await coordinator.start();
    const draft = await coordinator.saveDraft({
      order_type: 'takeaway',
      lines: [
        { item_id: 'item-kitchen', quantity: 1, modifiers: ['option-1'] },
        { item_id: 'item-bar', quantity: 2 },
      ],
      cash_payment: {
        amount_minor: 2200,
        collected: true,
        idempotency_key: '8d7c2e84-5d8a-4e3d-9c77-1a1c2f3b4d5e',
      },
    });
    assert.equal(draft.state, 'pending');
    assert.equal(Number(f.db.raw.prepare('SELECT COUNT(*) AS n FROM orders').get()?.n), 0);
    assert.equal(Number(f.db.raw.prepare('SELECT COUNT(*) AS n FROM kitchen_tickets').get()?.n), 0);
    assert.equal(Number(f.db.raw.prepare('SELECT COUNT(*) AS n FROM payments').get()?.n), 0);

    online = true;
    for (const listener of onlineListeners) listener();
    for (let attempt = 0; attempt < 100 && orderRequests === 0; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    assert.equal(orderRequests, 1);
    let queued = (await outbox.list(scope))[0];
    assert.equal(queued.state, 'pending');
    assert.equal(Number(f.db.raw.prepare('SELECT COUNT(*) AS n FROM orders').get()?.n), 1);
    assert.equal(Number(f.db.raw.prepare('SELECT COUNT(*) AS n FROM kitchen_tickets').get()?.n), 2);
    assert.equal(Number(f.db.raw.prepare('SELECT COUNT(*) AS n FROM payments').get()?.n), 0);

    // Retry at the persisted due time: the same operation ID replays the
    // accepted order, so the server must not create a second order or tickets.
    fakeNow = queued.nextAttemptAt;
    await coordinator.syncNow();
    queued = (await outbox.list(scope))[0];
    assert.equal(queued.state, 'succeeded');
    assert.equal(orderRequests, 2);
    assert.equal(Number(f.db.raw.prepare('SELECT COUNT(*) AS n FROM orders').get()?.n), 1);
    assert.equal(Number(f.db.raw.prepare('SELECT COUNT(*) AS n FROM kitchen_tickets').get()?.n), 2);
    assert.equal(Number(f.db.raw.prepare('SELECT COUNT(*) AS n FROM payments WHERE status=\'recorded\' AND method=\'cash\'').get()?.n), 1);
    assert.equal((f.db.raw.prepare('SELECT status FROM orders WHERE id=(SELECT id FROM orders LIMIT 1)').get() as {status:string}).status, 'paid');

    const replay = await f.app.request('/orders/' +
      (f.db.raw.prepare('SELECT id FROM orders LIMIT 1').get() as {id:string}).id +
      '/payments/cash', {
        method: 'POST',
        headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
        body: JSON.stringify({ amount_minor: 2200, cash_collected: true,
          idempotency_key: '8d7c2e84-5d8a-4e3d-9c77-1a1c2f3b4d5e' }),
      }, f.env);
    assert.equal(replay.status, 200);
    assert.equal((await replay.json() as { replayed: boolean }).replayed, true);
    coordinator.stop();
    outbox.close();
  });

  it('reconciles local kitchen events idempotently across all cloud station tickets', async () => {
    const f = fixture();
    const accepted = await submit(f);
    assert.equal(accepted.status, 201);
    const order = await accepted.json() as { order_id: string };
    const ticketIds = (f.db.raw.prepare('SELECT id FROM kitchen_tickets WHERE order_id=? ORDER BY id')
      .all(order.order_id) as Array<{ id: string }>).map((row) => row.id);
    assert.equal(ticketIds.length, 2);

    f.db.raw.prepare("UPDATE staff_users SET role='kitchen' WHERE id='staff-1'").run();
    const firstEvent = '8d7c2e84-5d8a-4e3d-9c77-1a1c2f3b4d5e';
    const localTicketId = '9d7c2e84-5d8a-4e3d-9c77-1a1c2f3b4d5e';
    const request = (eventId: string, status: string, expectedVersion: number) =>
      f.app.request('/kds/reconcile-local-status', {
        method: 'POST',
        headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          event_id: eventId, local_ticket_id: localTicketId, order_operation_id: OPERATION_ID,
          expected_version: expectedVersion, status, cloud_ticket_ids: ticketIds,
        }),
      }, f.env);

    const preparing = await request(firstEvent, 'preparing', 1);
    assert.equal(preparing.status, 200);
    assert.equal((await preparing.json() as { replayed: boolean }).replayed, false);
    assert.equal(Number(f.db.raw.prepare("SELECT COUNT(*) AS n FROM kitchen_tickets WHERE order_id=? AND status='preparing'")
      .get(order.order_id)?.n), 2);
    assert.equal(Number(f.db.raw.prepare('SELECT COUNT(*) AS n FROM kds_local_status_reconciliations WHERE event_id=?')
      .get(firstEvent)?.n), 2);
    assert.equal(Number(f.db.raw.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE event_type='kds.local_status_reconciled'")
      .get()?.n), 1);
    assert.throws(() => f.db.raw.prepare("UPDATE kds_local_status_reconciliations SET to_status='ready'").run(), /immutable/);
    assert.throws(() => f.db.raw.prepare('DELETE FROM kds_local_status_reconciliations').run(), /immutable/);

    const replay = await request(firstEvent, 'preparing', 1);
    assert.equal(replay.status, 200);
    assert.equal((await replay.json() as { replayed: boolean }).replayed, true);
    const conflict = await request(firstEvent, 'ready', 2);
    assert.equal(conflict.status, 409);

    f.db.raw.prepare("UPDATE staff_users SET role='cashier' WHERE id='staff-1'").run();
    const forbidden = await request('ad7c2e84-5d8a-4e3d-9c77-1a1c2f3b4d5e', 'ready', 2);
    assert.equal(forbidden.status, 403);
    f.db.raw.prepare("UPDATE staff_users SET role='kitchen' WHERE id='staff-1'").run();
    const ready = await request('ad7c2e84-5d8a-4e3d-9c77-1a1c2f3b4d5e', 'ready', 2);
    assert.equal(ready.status, 200);
    f.db.raw.prepare("UPDATE staff_users SET role='waiter' WHERE id='staff-1'").run();
    const served = await request('bd7c2e84-5d8a-4e3d-9c77-1a1c2f3b4d5e', 'served', 3);
    assert.equal(served.status, 200);
    assert.equal(Number(f.db.raw.prepare("SELECT COUNT(*) AS n FROM kitchen_tickets WHERE order_id=? AND status='served'")
      .get(order.order_id)?.n), 2);
  });

  it('does not partially advance cloud tickets when a station has diverged', async () => {
    const f = fixture();
    const accepted = await submit(f);
    const order = await accepted.json() as { order_id: string };
    const ticketIds = (f.db.raw.prepare('SELECT id FROM kitchen_tickets WHERE order_id=? ORDER BY id')
      .all(order.order_id) as Array<{ id: string }>).map((row) => row.id);
    f.db.raw.prepare("UPDATE kitchen_tickets SET status='preparing' WHERE id=?").run(ticketIds[0]);
    f.db.raw.prepare("UPDATE staff_users SET role='kitchen' WHERE id='staff-1'").run();
    const response = await f.app.request('/kds/reconcile-local-status', {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        event_id: '8d7c2e84-5d8a-4e3d-9c77-1a1c2f3b4d5e',
        local_ticket_id: '9d7c2e84-5d8a-4e3d-9c77-1a1c2f3b4d5e',
        order_operation_id: OPERATION_ID, expected_version: 1, status: 'preparing',
        cloud_ticket_ids: ticketIds,
      }),
    }, f.env);
    assert.equal(response.status, 409);
    const states = f.db.raw.prepare('SELECT status FROM kitchen_tickets WHERE order_id=? ORDER BY id')
      .all(order.order_id) as Array<{ status: string }>;
    assert.deepEqual(states.map((row) => row.status), ['preparing', 'queued']);
    assert.equal(Number(f.db.raw.prepare('SELECT COUNT(*) AS n FROM kds_local_status_reconciliations').get()?.n), 0);
  });

});


class OfflineFirstHostRuntime implements OrderSyncRuntime {
  online = false;
  private onlineHandler?: () => void;
  private offlineHandler?: () => void;
  isOnline() { return this.online; }
  onOnline(callback: () => void) { this.onlineHandler = callback; return () => { this.onlineHandler = undefined; }; }
  onOffline(callback: () => void) { this.offlineHandler = callback; return () => { this.offlineHandler = undefined; }; }
  setOnline(value: boolean) {
    this.online = value;
    if (value) this.onlineHandler?.(); else this.offlineHandler?.();
  }
  setTimer(callback: () => void, delayMs: number) { return setTimeout(callback, delayMs); }
  clearTimer(timer: ReturnType<typeof setTimeout>) { clearTimeout(timer); }
}

describe('POS host end-to-end against the real Worker order and KDS routes', () => {
  it('keeps offline drafts local, then accepts one cloud order and replays kitchen state to all station tickets', async () => {
    const f = fixture();
    f.db.raw.prepare("UPDATE staff_users SET role='owner' WHERE id='staff-1'").run();
    const runtime = new OfflineFirstHostRuntime();
    const localDb = `pos-host-local-${crypto.randomUUID()}`;
    const outbox = new IndexedDbOrderOutbox(`${localDb}-outbox`);
    const localStore = new IndexedDbLocalKitchenStore(`${localDb}-kitchen`);
    const hub = new LocalKitchenHubService(new MemoryLocalKitchenRepository());
    const localTicketId = '8d7c2e84-5d8a-4e3d-9c77-1a1c2f3b4d5e';
    const ids = [localTicketId, '9d7c2e84-5d8a-4e3d-9c77-1a1c2f3b4d5e'];
    const transport: LocalKitchenTransport = {
      async publish(input) {
        return (await hub.publish({ businessId:'biz-1', outletId:'outlet-1', deviceId:'device-1', role:'waiter' }, input)).ticket;
      },
      async transition(event) {
        return (await hub.transition({ businessId:'biz-1', outletId:'outlet-1', deviceId:'device-1', role:'kitchen' }, event)).ticket;
      },
      async list() {
        return hub.list({ businessId:'biz-1', outletId:'outlet-1', deviceId:'device-1', role:'owner' });
      },
      async reconcile(input) {
        return hub.reconcile({ businessId:'biz-1', outletId:'outlet-1', deviceId:'device-1', role:'waiter' }, input);
      },
    };
    const localKitchen = new LocalKitchenCoordinator(
      { businessId:'biz-1', outletId:'outlet-1' }, 'device-1', localStore, transport,
      () => 100, () => ids.shift() ?? crypto.randomUUID(),
    );
    const fetcher: typeof fetch = async (input, init = {}) => {
      const url = new URL(String(input));
      return f.app.request(`${url.pathname}${url.search}`, {
        method: init.method ?? 'GET',
        headers: init.headers,
        body: init.body,
      }, f.env);
    };
    const host = new PosOrderKitchenHost({
      outbox,
      scope: { businessId:'biz-1', outletId:'outlet-1', deviceId:'device-1' },
      apiBaseUrl:'https://pos-api.example.test',
      getAccessToken:() => TOKEN,
      localKitchen,
      resolveCloudTicketIds:createCloudKdsTicketResolver({
        apiBaseUrl:'https://pos-api.example.test', getAccessToken:() => TOKEN, fetcher,
      }),
      cloudStatus:createCloudKdsStatusReconciler({
        apiBaseUrl:'https://pos-api.example.test', getAccessToken:() => TOKEN, fetcher,
      }),
      fetcher,
      runtime,
    });

    await host.start();
    const localOrder: LocalKitchenOrder = {
      orderType:'takeaway',
      lines:[{ itemId:'item-kitchen', name:'Jollof Rice', quantity:1, station:'kitchen' }],
    };
    const draft = await host.saveDraft({
      order_type:'takeaway',
      lines:[{ item_id:'item-kitchen', quantity:1 }, { item_id:'item-bar', quantity:2 }],
      local_kitchen_order:localOrder,
    });
    assert.equal(draft.state, 'pending');
    assert.equal(Number(f.db.raw.prepare('SELECT COUNT(*) AS n FROM orders').get()?.n), 0);
    assert.equal(Number(f.db.raw.prepare('SELECT COUNT(*) AS n FROM kitchen_tickets').get()?.n), 0);
    assert.equal((await localStore.list({ businessId:'biz-1', outletId:'outlet-1' })).length, 1);

    await host.changeKitchenStatus(localTicketId, 'preparing');
    runtime.setOnline(true);
    await host.syncNow();

    assert.equal(Number(f.db.raw.prepare('SELECT COUNT(*) AS n FROM orders').get()?.n), 1);
    assert.equal(Number(f.db.raw.prepare('SELECT COUNT(*) AS n FROM kitchen_tickets').get()?.n), 2);
    assert.equal(Number(f.db.raw.prepare('SELECT COUNT(*) AS n FROM payments').get()?.n), 0);
    assert.equal(Number(f.db.raw.prepare('SELECT COUNT(*) AS n FROM kds_local_status_reconciliations').get()?.n), 2);
    const statuses = f.db.raw.prepare('SELECT status FROM kitchen_tickets ORDER BY station').all().map((row: any) => row.status);
    assert.deepEqual(statuses, ['preparing', 'preparing']);
    const operation = (await outbox.list({ businessId:'biz-1', outletId:'outlet-1', deviceId:'device-1' }))[0];
    assert.equal(operation.state, 'succeeded');
    host.stop();
  });
});
