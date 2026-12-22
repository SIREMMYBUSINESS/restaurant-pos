import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { Hono } from 'hono';
import { hashStaffPin } from '../src/auth';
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
const WAITER_TOKEN = 'c'.repeat(64);
const PROPOSAL = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
async function fixture() {
  const db = new TestDb(), q = (sql: string, ...values: unknown[]) => db.raw.prepare(sql).run(...values as never[]);
  const managerPinHash = await hashStaffPin('481592');
  const waiterTokenHash = createHash('sha256').update(WAITER_TOKEN).digest('hex');
  q("INSERT INTO businesses(id,name,slug) VALUES('biz','Restaurant','restaurant')");
  q("INSERT INTO outlets(id,business_id,name,code) VALUES('outlet','biz','Main','MAIN')");
  q("INSERT INTO staff_users(id,business_id,display_name,role) VALUES('waiter','biz','Waiter','waiter')");
  q("INSERT INTO staff_users(id,business_id,display_name,role,pin_hash) VALUES('manager','biz','Floor Manager','manager',?)", managerPinHash);
  q("INSERT INTO staff_outlet_access(business_id,staff_user_id,outlet_id) VALUES('biz','waiter','outlet')");
  q("INSERT INTO staff_outlet_access(business_id,staff_user_id,outlet_id) VALUES('biz','manager','outlet')");
  q("INSERT INTO pos_devices(id,business_id,outlet_id,staff_user_id,device_label) VALUES('waiter-device','biz','outlet','waiter','Waiter POS')");
  q("INSERT INTO auth_sessions(id,business_id,staff_user_id,outlet_id,device_id,token_hash,expires_at) VALUES('waiter-session','biz','waiter','outlet','waiter-device',?,'2099-01-01T00:00:00.000Z')", waiterTokenHash);
  q("INSERT INTO menu_categories(id,business_id,name) VALUES('food','biz','Food')");
  q("INSERT INTO menu_items(id,business_id,category_id,name,price_minor) VALUES('rice','biz','food','Jollof Rice',500)");
  q("INSERT INTO orders(id,business_id,outlet_id,client_uuid,order_number,order_type,status,currency,subtotal_minor,tax_minor,discount_minor,total_minor,notes,created_by) VALUES('order','biz','outlet','client','POS-1','takeaway','submitted','GMD',1000,0,0,1000,NULL,'waiter')");
  q("INSERT INTO order_lines(id,business_id,order_id,item_id,item_name_snapshot,quantity,unit_price_minor,line_total_minor,preparation_station,notes,tax_name_snapshot) VALUES('line','biz','order','rice','Jollof Rice',2,500,1000,'kitchen',NULL,'VAT')");
  q("INSERT INTO kitchen_tickets(id,business_id,outlet_id,order_id,station,status) VALUES('ticket','biz','outlet','order','kitchen','queued')");
  q("INSERT INTO kitchen_ticket_lines(business_id,ticket_id,order_line_id,quantity,item_name_snapshot,notes_snapshot,preparation_station_snapshot,modifiers_snapshot_json) VALUES('biz','ticket','line',2,'Jollof Rice',NULL,'kitchen','[]')");
  const app = new Hono<AuthEnv>();
  registerOrderAmendmentProposalRoutes(app);
  return { db, app, env: { DB: db as unknown as D1Database } };
}
function request(f: Awaited<ReturnType<typeof fixture>>, token: string, path: string, method: string, value?: unknown) {
  return f.app.request(path, { method, headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: value === undefined ? undefined : JSON.stringify(value) }, f.env);
}
async function createProposal(f: Awaited<ReturnType<typeof fixture>>) {
  const response = await request(f, WAITER_TOKEN, '/orders/order/amendment-proposals', 'POST', {
    proposal_uuid: PROPOSAL, expected_revision: 1, reason: 'Customer requested a quantity correction',
    lines: [{ line_id: 'line', item_id: 'rice', quantity: 3, modifiers: [], notes: 'No pepper' }],
  });
  assert.equal(response.status, 201);
  return await response.json() as { proposal_id: string };
}

describe('manager approval and rejection of saved-order amendment proposals', () => {
  it('applies the proposal, advances order and KDS events, and accepts only once in one transaction', async () => {
    const f = await fixture();
    try {
      const { proposal_id } = await createProposal(f);
      const response = await request(f, WAITER_TOKEN, `/orders/order/amendment-proposals/${proposal_id}/approve`, 'POST', { manager_user_id: 'manager', pin: '481592' });
      assert.equal(response.status, 201);
      const result = await response.json() as { revision: number; total_minor: number; status: string; replayed: boolean };
      assert.equal(result.revision, 2);
      assert.equal(result.total_minor, 1500);
      assert.equal(result.status, 'accepted');
      assert.equal(result.replayed, false);
      const proposal = f.db.raw.prepare("SELECT state,decided_by_user_id,decision_result_json FROM order_amendment_proposals WHERE id=?").get(proposal_id) as {state:string;decided_by_user_id:string;decision_result_json:string};
      assert.equal(proposal.state, 'accepted');
      assert.equal(proposal.decided_by_user_id, 'manager');
      assert.equal(JSON.parse(proposal.decision_result_json).revision, 2);
      const order = f.db.raw.prepare("SELECT revision_number,total_minor FROM orders WHERE id='order'").get() as {revision_number:number;total_minor:number};
      assert.deepEqual({...order}, { revision_number: 2, total_minor: 1500 });
      const amendment = f.db.raw.prepare("SELECT actor_user_id,actor_role FROM order_amendments WHERE order_id='order'").get() as {actor_user_id:string;actor_role:string};
      assert.deepEqual({...amendment}, { actor_user_id: 'manager', actor_role: 'manager' });
      const original = f.db.raw.prepare("SELECT quantity,item_name_snapshot FROM kitchen_ticket_lines WHERE ticket_id='ticket'").get() as {quantity:number;item_name_snapshot:string};
      assert.deepEqual({...original}, { quantity: 2, item_name_snapshot: 'Jollof Rice' });
      assert.equal(Number(f.db.raw.prepare("SELECT COUNT(*) AS n FROM kitchen_amendment_events WHERE order_id='order'").get()?.n), 2);
      const eventKinds = f.db.raw.prepare("SELECT event_kind FROM kitchen_amendment_events WHERE order_id='order' ORDER BY event_index").all() as Array<{event_kind:string}>;
      assert.deepEqual(eventKinds.map(event => event.event_kind), ['quantity_changed','line_note_changed']);
      assert.equal(Number(f.db.raw.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE event_type='order.amendment.proposal.approved'").get()?.n), 1);
      assert.equal(String(f.db.raw.prepare("SELECT actor_user_id FROM audit_events WHERE event_type='order.amendment.proposal.approved'").get()?.actor_user_id), 'manager');
      const replay = await request(f, WAITER_TOKEN, `/orders/order/amendment-proposals/${proposal_id}/approve`, 'POST', { manager_user_id: 'manager', pin: '481592' });
      assert.equal(replay.status, 200);
      assert.equal((await replay.json() as {replayed:boolean}).replayed, true);
      assert.equal(Number(f.db.raw.prepare("SELECT COUNT(*) AS n FROM order_amendments WHERE order_id='order'").get()?.n), 1);
    } finally { f.db.close(); }
  });

  it('rejects a proposal with a fresh manager PIN without changing the order', async () => {
    const f = await fixture();
    try {
      const { proposal_id } = await createProposal(f);
      const response = await request(f, WAITER_TOKEN, `/orders/order/amendment-proposals/${proposal_id}/reject`, 'POST',
        { manager_user_id: 'manager', pin: '481592', reason: 'Kitchen cannot fulfil this change' });
      assert.equal(response.status, 200);
      assert.equal((await response.json() as {state:string}).state, 'rejected');
      const proposal = f.db.raw.prepare("SELECT state,decided_by_user_id,terminal_reason FROM order_amendment_proposals WHERE id=?").get(proposal_id) as {state:string;decided_by_user_id:string;terminal_reason:string};
      assert.deepEqual({...proposal}, { state: 'rejected', decided_by_user_id: 'manager', terminal_reason: 'Kitchen cannot fulfil this change' });
      const order = f.db.raw.prepare("SELECT revision_number,total_minor FROM orders WHERE id='order'").get() as {revision_number:number;total_minor:number};
      assert.deepEqual({...order}, { revision_number: 1, total_minor: 1000 });
      assert.equal(Number(f.db.raw.prepare("SELECT COUNT(*) AS n FROM order_amendments").get()?.n), 0);
    } finally { f.db.close(); }
  });

  it('rejects self-approval and invalid manager PIN without applying an amendment', async () => {
    const f = await fixture();
    try {
      const { proposal_id } = await createProposal(f);
      const self = await request(f, WAITER_TOKEN, `/orders/order/amendment-proposals/${proposal_id}/approve`, 'POST', { manager_user_id: 'waiter', pin: '481592' });
      assert.equal(self.status, 403);
      const invalid = await request(f, WAITER_TOKEN, `/orders/order/amendment-proposals/${proposal_id}/approve`, 'POST', { manager_user_id: 'manager', pin: '000000' });
      assert.equal(invalid.status, 403);
      assert.equal(Number(f.db.raw.prepare("SELECT COUNT(*) AS n FROM order_amendments").get()?.n), 0);
      assert.equal(Number(f.db.raw.prepare("SELECT revision_number FROM orders WHERE id='order'").get()?.revision_number), 1);
    } finally { f.db.close(); }
  });

  it('fails closed when the requester device is revoked before manager approval', async () => {
    const f = await fixture();
    try {
      const { proposal_id } = await createProposal(f);
      f.db.raw.prepare("UPDATE pos_devices SET revoked_at='2026-12-22T00:00:00.000Z' WHERE id='waiter-device'").run();
      const response = await request(f, WAITER_TOKEN, `/orders/order/amendment-proposals/${proposal_id}/approve`, 'POST', { manager_user_id: 'manager', pin: '481592' });
      assert.equal(response.status, 401);
      assert.equal(Number(f.db.raw.prepare("SELECT COUNT(*) AS n FROM order_amendments").get()?.n), 0);
      assert.equal(Number(f.db.raw.prepare("SELECT revision_number FROM orders WHERE id='order'").get()?.revision_number), 1);
    } finally { f.db.close(); }
  });
  it('loads the manager queue with a fresh manager PIN while keeping only the waiter session active', async () => {
    const f = await fixture();
    try {
      await createProposal(f);
      const response = await request(f, WAITER_TOKEN, '/amendment-proposals/manager-queue', 'POST',
        { manager_user_id: 'manager', pin: '481592' });
      assert.equal(response.status, 200);
      const result = await response.json() as { proposals: Array<{ proposal: { reason: string }; requester: { user_id: string } }> };
      assert.equal(result.proposals.length, 1);
      assert.equal(result.proposals[0].proposal.reason, 'Customer requested a quantity correction');
      assert.equal(result.proposals[0].requester.user_id, 'waiter');
      assert.equal(Number(f.db.raw.prepare("SELECT COUNT(*) AS n FROM auth_sessions WHERE staff_user_id='manager'").get()?.n), 0);
    } finally { f.db.close(); }
  });
  it('expires a proposal before returning the manager queue and never changes the order', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-22T18:00:00.000Z') });
    const f = await fixture();
    try {
      const { proposal_id } = await createProposal(f);
      t.mock.timers.tick(11 * 60 * 1000);
      const response = await request(f, WAITER_TOKEN, '/amendment-proposals/manager-queue', 'POST',
        { manager_user_id: 'manager', pin: '481592' });
      assert.equal(response.status, 200);
      assert.deepEqual((await response.json() as {proposals:unknown[]}).proposals, []);
      assert.equal(String(f.db.raw.prepare("SELECT state FROM order_amendment_proposals WHERE id=?").get(proposal_id)?.state), 'expired');
      assert.equal(Number(f.db.raw.prepare("SELECT revision_number FROM orders WHERE id='order'").get()?.revision_number), 1);
      assert.equal(Number(f.db.raw.prepare("SELECT COUNT(*) AS n FROM order_amendments").get()?.n), 0);
    } finally { f.db.close(); }
  });

  it('enforces the persistent manager PIN lockout before approval', async () => {
    const f = await fixture();
    try {
      const { proposal_id } = await createProposal(f);
      for (let attempt = 0; attempt < 5; attempt++) {
        const invalid = await request(f, WAITER_TOKEN, `/orders/order/amendment-proposals/${proposal_id}/approve`, 'POST',
          { manager_user_id: 'manager', pin: '000000' });
        assert.equal(invalid.status, 403);
      }
      const locked = await request(f, WAITER_TOKEN, `/orders/order/amendment-proposals/${proposal_id}/approve`, 'POST',
        { manager_user_id: 'manager', pin: '481592' });
      assert.equal(locked.status, 429);
      assert.equal(Number(f.db.raw.prepare("SELECT COUNT(*) AS n FROM order_amendments").get()?.n), 0);
      assert.equal(Number(f.db.raw.prepare("SELECT revision_number FROM orders WHERE id='order'").get()?.revision_number), 1);
    } finally { f.db.close(); }
  });

  it('does not create a manager session during same-terminal approval', async () => {
    const f = await fixture();
    try {
      const { proposal_id } = await createProposal(f);
      const response = await request(f, WAITER_TOKEN, `/orders/order/amendment-proposals/${proposal_id}/approve`, 'POST',
        { manager_user_id: 'manager', pin: '481592' });
      assert.equal(response.status, 201);
      assert.equal(Number(f.db.raw.prepare("SELECT COUNT(*) AS n FROM auth_sessions WHERE staff_user_id='manager'").get()?.n), 0);
      assert.equal(Number(f.db.raw.prepare("SELECT COUNT(*) AS n FROM auth_sessions WHERE staff_user_id='waiter' AND revoked_at IS NULL").get()?.n), 1);
      const amendment = f.db.raw.prepare("SELECT actor_user_id,actor_device_id FROM order_amendments WHERE order_id='order'").get() as {actor_user_id:string;actor_device_id:string};
      assert.deepEqual({...amendment},{actor_user_id:'manager',actor_device_id:'waiter-device'});
    } finally { f.db.close(); }
  });

});
