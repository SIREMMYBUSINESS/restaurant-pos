import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { Hono } from 'hono';
import { registerOrderAmendmentProposalRoutes } from '../src/order-amendment-proposals';
import type { AuthEnv } from '../src/auth';

class Statement {
  private values: unknown[] = [];
  constructor(private db: DatabaseSync, private sql: string) {}
  bind(...values: unknown[]) { this.values = values; return this; }
  async first<T>() { return (this.db.prepare(this.sql).get(...this.values as never[]) ?? null) as T | null; }
  async all<T>() { return { results: this.db.prepare(this.sql).all(...this.values as never[]) as T[] }; }
  async run() { const result = this.db.prepare(this.sql).run(...this.values as never[]); return { success: true, meta: { changes: Number(result.changes) } }; }
}
class TestDb {
  raw = new DatabaseSync(':memory:');
  constructor() {
    this.raw.exec('PRAGMA foreign_keys=ON');
    for (const file of readdirSync(join(process.cwd(), 'migrations')).filter(x => x.endsWith('.sql')).sort())
      this.raw.exec(readFileSync(join(process.cwd(), 'migrations', file), 'utf8'));
  }
  prepare(sql: string) { return new Statement(this.raw, sql); }
  async batch(statements: Statement[]) {
    this.raw.exec('BEGIN IMMEDIATE');
    try { const results = []; for (const statement of statements) results.push(await statement.run()); this.raw.exec('COMMIT'); return results; }
    catch (error) { this.raw.exec('ROLLBACK'); throw error; }
  }
  close() { this.raw.close(); }
}
const TOKEN = 'b'.repeat(64);
const PROPOSAL = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
async function fixture() {
  const db = new TestDb(), q = (sql: string, ...values: unknown[]) => db.raw.prepare(sql).run(...values as never[]);
  const tokenHash = createHash('sha256').update(TOKEN).digest('hex');
  q("INSERT INTO businesses(id,name,slug) VALUES('biz','Restaurant','restaurant')");
  q("INSERT INTO outlets(id,business_id,name,code) VALUES('outlet','biz','Main','MAIN')");
  q("INSERT INTO staff_users(id,business_id,display_name,role) VALUES('waiter','biz','Waiter','waiter')");
  q("INSERT INTO staff_outlet_access(business_id,staff_user_id,outlet_id) VALUES('biz','waiter','outlet')");
  q("INSERT INTO pos_devices(id,business_id,outlet_id,staff_user_id,device_label) VALUES('device','biz','outlet','waiter','POS')");
  q("INSERT INTO auth_sessions(id,business_id,staff_user_id,outlet_id,device_id,token_hash,expires_at) VALUES('session','biz','waiter','outlet','device',?,'2099-01-01T00:00:00.000Z')", tokenHash);
  q("INSERT INTO menu_categories(id,business_id,name) VALUES('food','biz','Food')");
  q("INSERT INTO menu_items(id,business_id,category_id,name,price_minor) VALUES('rice','biz','food','Jollof Rice',500)");
  q("INSERT INTO orders(id,business_id,outlet_id,client_uuid,order_number,order_type,status,currency,subtotal_minor,tax_minor,discount_minor,total_minor,notes,created_by) VALUES('order','biz','outlet','client','POS-1','takeaway','submitted','GMD',1000,0,0,1000,NULL,'waiter')");
  q("INSERT INTO order_lines(id,business_id,order_id,item_id,item_name_snapshot,quantity,unit_price_minor,line_total_minor,preparation_station,notes,tax_name_snapshot) VALUES('line','biz','order','rice','Jollof Rice',2,500,1000,'kitchen',NULL,'VAT')");
  const app = new Hono<AuthEnv>();
  registerOrderAmendmentProposalRoutes(app);
  return { db, app, env: { DB: db as unknown as D1Database } };
}
function body(proposalUuid = PROPOSAL, quantity = 3) {
  return { proposal_uuid: proposalUuid, expected_revision: 1, reason: 'Customer requested a quantity correction',
    lines: [{ line_id: 'line', item_id: 'rice', quantity, modifiers: [], notes: 'No pepper' }] };
}
function request(f: Awaited<ReturnType<typeof fixture>>, path: string, method: string, value?: unknown) {
  return f.app.request(path, { method, headers: { authorization: 'Bearer ' + TOKEN, 'content-type': 'application/json' },
    body: value === undefined ? undefined : JSON.stringify(value) }, f.env);
}
describe('manager-approval proposal submission', () => {
  it('creates an awaiting-manager proposal without changing the order or kitchen projection', async () => {
    const f = await fixture();
    try {
      const before = f.db.raw.prepare("SELECT revision_number,total_minor FROM orders WHERE id='order'").get();
      const response = await request(f, '/orders/order/amendment-proposals', 'POST', body());
      assert.equal(response.status, 201);
      const result = await response.json() as { proposal_id: string; state: string; expires_at: string };
      assert.equal(result.state, 'awaiting_manager');
      assert.ok(Date.parse(result.expires_at) > Date.now());
      assert.deepEqual(f.db.raw.prepare("SELECT revision_number,total_minor FROM orders WHERE id='order'").get(), before);
      assert.equal(Number(f.db.raw.prepare("SELECT COUNT(*) AS n FROM order_amendments").get()?.n), 0);
      assert.equal(Number(f.db.raw.prepare("SELECT quantity FROM order_lines WHERE id='line'").get()?.quantity), 2);
      const stored = f.db.raw.prepare('SELECT canonical_payload_json,payload_hash FROM order_amendment_proposals WHERE id=?').get(result.proposal_id) as {canonical_payload_json:string;payload_hash:string};
      assert.equal(stored.canonical_payload_json.includes('pin'), false);
      assert.equal(stored.payload_hash.length, 64);
    } finally { f.db.close(); }
  });
  it('replays an identical proposal UUID and rejects reuse with changed content', async () => {
    const f = await fixture();
    try {
      const first = await request(f, '/orders/order/amendment-proposals', 'POST', body());
      const id = (await first.json() as { proposal_id: string }).proposal_id;
      const replay = await request(f, '/orders/order/amendment-proposals', 'POST', body());
      assert.equal(replay.status, 200);
      assert.equal((await replay.json() as { proposal_id: string; replayed: boolean }).proposal_id, id);
      const conflict = await request(f, '/orders/order/amendment-proposals', 'POST', body(PROPOSAL, 4));
      assert.equal(conflict.status, 409);
    } finally { f.db.close(); }
  });
  it('allows only one live proposal per order and supports requester cancellation', async () => {
    const f = await fixture();
    try {
      const first = await request(f, '/orders/order/amendment-proposals', 'POST', body());
      const id = (await first.json() as { proposal_id: string }).proposal_id;
      const second = await request(f, '/orders/order/amendment-proposals', 'POST', body('cccccccc-cccc-4ccc-8ccc-cccccccccccc'));
      assert.equal(second.status, 409);
      const cancel = await request(f, `/orders/order/amendment-proposals/${id}/cancel`, 'POST');
      assert.equal(cancel.status, 200);
      assert.equal((await cancel.json() as { state: string }).state, 'cancelled');
      const read = await request(f, `/orders/order/amendment-proposals/${id}`, 'GET');
      assert.equal((await read.json() as { state: string }).state, 'cancelled');
    } finally { f.db.close(); }
  });
  it('rejects PIN-bearing proposals and stale revisions', async () => {
    const f = await fixture();
    try {
      const withPin = await request(f, '/orders/order/amendment-proposals', 'POST', { ...body(), pin: '123456' });
      assert.equal(withPin.status, 400);
      const stale = await request(f, '/orders/order/amendment-proposals', 'POST', { ...body(), expected_revision: 2 });
      assert.equal(stale.status, 409);
    } finally { f.db.close(); }
  });
});
