import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, it } from 'node:test';
import { Hono } from 'hono';
import { registerKdsRoutes } from '../src/kds';
import type { AuthEnv } from '../src/auth';

class SqliteD1Statement {
  private values: unknown[] = [];
  constructor(private readonly db: DatabaseSync, private readonly sql: string) {}
  bind(...values: unknown[]) { this.values = values; return this; }
  async first<T>() { return (this.db.prepare(this.sql).get(...(this.values as never[])) ?? null) as T | null; }
  async all<T>() { return { results: this.db.prepare(this.sql).all(...(this.values as never[])) as T[] }; }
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
    for (const migration of readdirSync(join(root, 'migrations')).filter((name) => name.endsWith('.sql')).sort()) {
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
    } catch (error) { this.raw.exec('ROLLBACK'); throw error; }
  }
  close() { this.raw.close(); }
}
const fixtures: SqliteD1[] = [];
const TOKEN = 'b'.repeat(64);
function fixture(role: 'owner' | 'manager' | 'cashier' | 'waiter' | 'kitchen' = 'kitchen') {
  const db = new SqliteD1();
  fixtures.push(db);
  const run = (sql: string, values: unknown[]) => db.raw.prepare(sql).run(...(values as never[]));
  run('INSERT INTO businesses (id,name,slug) VALUES (?,?,?)', ['biz-1','Restaurant','restaurant']);
  run('INSERT INTO outlets (id,business_id,name,code) VALUES (?,?,?,?)', ['out-1','biz-1','Main','MAIN']);
  run('INSERT INTO outlets (id,business_id,name,code) VALUES (?,?,?,?)', ['out-2','biz-1','Other','OTHER']);
  run('INSERT INTO staff_users (id,business_id,display_name,role) VALUES (?,?,?,?)', ['staff-1','biz-1','Staff',role]);
  run('INSERT INTO staff_outlet_access (business_id,staff_user_id,outlet_id) VALUES (?,?,?)', ['biz-1','staff-1','out-1']);
  run('INSERT INTO pos_devices (id,business_id,outlet_id,staff_user_id,device_label) VALUES (?,?,?,?,?)', ['device-1','biz-1','out-1','staff-1','KDS']);
  const tokenHash = createHash('sha256').update(TOKEN).digest('hex');
  run('INSERT INTO auth_sessions (id,business_id,staff_user_id,outlet_id,device_id,token_hash,expires_at) VALUES (?,?,?,?,?,?,?)',
    ['session-1','biz-1','staff-1','out-1','device-1',tokenHash,'2099-01-01T00:00:00.000Z']);
  run('INSERT INTO menu_categories (id,business_id,name) VALUES (?,?,?)', ['cat-1','biz-1','Food']);
  run('INSERT INTO menu_items (id,business_id,category_id,name,price_minor) VALUES (?,?,?,?,?)', ['item-1','biz-1','cat-1','Jollof',1000]);
  run('INSERT INTO orders (id,business_id,outlet_id,client_uuid,order_number,order_type,currency,subtotal_minor,tax_minor,discount_minor,total_minor,created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
    ['order-1','biz-1','out-1','client-1','POS-001','takeaway','GMD',1000,0,0,1000,'staff-1']);
  run('INSERT INTO order_lines (id,business_id,order_id,item_id,item_name_snapshot,quantity,unit_price_minor,line_total_minor) VALUES (?,?,?,?,?,?,?,?)',
    ['line-1','biz-1','order-1','item-1','Jollof Rice',2,500,1000]);
  run('INSERT INTO kitchen_tickets (id,business_id,outlet_id,order_id,station,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)',
    ['ticket-1','biz-1','out-1','order-1','kitchen','queued','2026-12-19T10:00:00.000Z','2026-12-19T10:00:00.000Z']);
  run('INSERT INTO kitchen_ticket_lines (business_id,ticket_id,order_line_id,quantity,item_name_snapshot,notes_snapshot,preparation_station_snapshot,modifiers_snapshot_json) VALUES (?,?,?,?,?,?,?,?)', ['biz-1','ticket-1','line-1',2,'Jollof Rice',null,'kitchen','[]']);
  run('INSERT INTO kitchen_tickets (id,business_id,outlet_id,order_id,station,status) VALUES (?,?,?,?,?,?)',
    ['ticket-other','biz-1','out-2','order-1','kitchen','queued']);
  const app = new Hono<AuthEnv>();
  registerKdsRoutes(app);
  return { db, app, env: { DB: db as unknown as D1Database } };
}
afterEach(() => { while (fixtures.length) fixtures.pop()!.close(); });
function request(f: ReturnType<typeof fixture>, path: string, method = 'GET', body?: unknown) {
  return f.app.request(path, {
    method, headers: { authorization: `Bearer ${TOKEN}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  }, f.env);
}
describe('outlet-scoped KDS API', () => {
  it('returns only the authenticated outlet queue with order and line snapshots', async () => {
    const f = fixture();
    const response = await request(f, '/kds/tickets');
    assert.equal(response.status, 200);
    const result = await response.json() as { tickets: Array<{ id: string; lines: Array<{ item_name: string; quantity: number }> }> };
    assert.deepEqual(result.tickets.map((ticket) => ticket.id), ['ticket-1']);
    assert.equal(result.tickets[0].lines[0].item_name, 'Jollof Rice');
    assert.equal(result.tickets[0].lines[0].quantity, 2);
  });
  it('filters by station and rejects invalid filters and oversized pages', async () => {
    const f = fixture();
    assert.equal((await request(f, '/kds/tickets?station=bar')).status, 200);
    assert.equal((await request(f, '/kds/tickets?station=grill')).status, 400);
    assert.equal((await request(f, '/kds/tickets?limit=51')).status, 400);
    assert.equal((await request(f, '/kds/tickets?status=queued,invalid')).status, 400);
  });
  it('denies cashiers and permits kitchen staff to advance a ticket', async () => {
    const cashier = fixture('cashier');
    assert.equal((await request(cashier, '/kds/tickets')).status, 403);
    const kitchen = fixture('kitchen');
    const response = await request(kitchen, '/kds/tickets/ticket-1/status', 'PATCH', { status: 'preparing' });
    assert.equal(response.status, 200);
    assert.equal((kitchen.db.raw.prepare('SELECT status FROM kitchen_tickets WHERE id=?').get('ticket-1') as {status:string}).status, 'preparing');
    assert.equal(Number(kitchen.db.raw.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE event_type='kds.ticket.status_changed'").get()?.n), 1);
  });
  it('enforces sequential transitions and assigns serving to front-of-house roles', async () => {
    const kitchen = fixture();
    assert.equal((await request(kitchen, '/kds/tickets/ticket-1/status', 'PATCH', { status: 'served' })).status, 409);
    assert.equal((await request(kitchen, '/kds/tickets/ticket-1/status', 'PATCH', { status: 'ready' })).status, 409);
    const waiter = fixture('waiter');
    assert.equal((await request(waiter, '/kds/tickets/ticket-1/status', 'PATCH', { status: 'served' })).status, 409);
    waiter.db.raw.prepare("UPDATE kitchen_tickets SET status='ready' WHERE id='ticket-1'").run();
    assert.equal((await request(waiter, '/kds/tickets/ticket-1/status', 'PATCH', { status: 'served' })).status, 200);
  });
  it('does not allow cross-outlet ticket reads or state changes', async () => {
    const f = fixture();
    assert.equal((await request(f, '/kds/tickets/ticket-other/status', 'PATCH', { status: 'preparing' })).status, 404);
    assert.equal((await request(f, '/kds/tickets?status=served')).status, 200);
  });
});
