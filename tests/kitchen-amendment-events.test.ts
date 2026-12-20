import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';

class TestDb {
  raw = new DatabaseSync(':memory:');
  constructor() {
    this.raw.exec('PRAGMA foreign_keys=ON');
    for (const file of readdirSync(join(process.cwd(), 'migrations')).filter((f) => f.endsWith('.sql')).sort()) {
      this.raw.exec(readFileSync(join(process.cwd(), 'migrations', file), 'utf8'));
    }
  }
  close() { this.raw.close(); }
}
function seed(db: TestDb) {
  const q = (sql: string, ...values: unknown[]) => db.raw.prepare(sql).run(...values as never[]);
  q("INSERT INTO businesses(id,name,slug) VALUES('biz','Test','test')");
  q("INSERT INTO outlets(id,business_id,name,code) VALUES('outlet','biz','Main','MAIN')");
  q("INSERT INTO staff_users(id,business_id,display_name,role,pin_hash) VALUES('manager','biz','Manager','manager','hash')");
  q("INSERT INTO staff_outlet_access(business_id,staff_user_id,outlet_id) VALUES('biz','manager','outlet')");
  q("INSERT INTO pos_devices(id,business_id,outlet_id,staff_user_id,device_label) VALUES('device','biz','outlet','manager','Register')");
  q("INSERT INTO menu_categories(id,business_id,name) VALUES('cat','biz','Food')");
  q("INSERT INTO menu_items(id,business_id,category_id,name,price_minor) VALUES('item','biz','cat','Burger',1200)");
  q(`INSERT INTO orders(id,business_id,outlet_id,client_uuid,order_number,order_type,status,currency,
      subtotal_minor,tax_minor,discount_minor,total_minor,created_by)
    VALUES('order','biz','outlet','client-order','POS-1','dine_in','submitted','GMD',1200,0,0,1200,'manager')`);
  q(`INSERT INTO order_lines(id,business_id,order_id,item_id,item_name_snapshot,quantity,unit_price_minor,line_total_minor)
    VALUES('line','biz','order','item','Burger',1,1200,1200)`);
  q("INSERT INTO kitchen_tickets(id,business_id,outlet_id,order_id,station) VALUES('ticket','biz','outlet','order','kitchen')");
  q("INSERT INTO kitchen_ticket_lines(business_id,ticket_id,order_line_id,quantity) VALUES('biz','ticket','line',1)");
  q(`INSERT INTO order_amendments(id,business_id,outlet_id,order_id,amendment_id,expected_revision,resulting_revision,
      actor_user_id,actor_role,actor_device_id,authorization_mode,authorization_at,reason,payload_hash,
      before_snapshot_json,after_snapshot_json,pricing_snapshot_json)
    VALUES('amend-row','biz','outlet','order','amendment-1',1,2,'manager','manager','device','online',
      '2026-12-20T12:00:00.000Z','Correct order',lower(hex(randomblob(32))),
      '{}','{}','{}')`);
}
const baseEvent = {
  id: 'event-1', business_id: 'biz', outlet_id: 'outlet', order_id: 'order',
  amendment_row_id: 'amend-row', event_index: 0, ticket_id: 'ticket', order_line_id: 'line',
  event_kind: 'quantity_changed', before_snapshot_json: '{"quantity":1}', after_snapshot_json: '{"quantity":2}',
};
function insertEvent(db: TestDb, event = baseEvent) {
  const keys = Object.keys(event);
  db.raw.prepare(`INSERT INTO kitchen_amendment_events (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`)
    .run(...Object.values(event) as never[]);
}
describe('append-only kitchen amendment event ledger', () => {
  it('records a correction without changing the original ticket-line identity or quantity', () => {
    const db = new TestDb(); seed(db); insertEvent(db);
    const original = db.raw.prepare("SELECT ticket_id,order_line_id,quantity FROM kitchen_ticket_lines WHERE business_id='biz'").get() as {
      ticket_id: string; order_line_id: string; quantity: number;
    };
    // node:sqlite returns null-prototype row objects; normalize before strict comparison.
    assert.deepEqual({ ...original }, { ticket_id: 'ticket', order_line_id: 'line', quantity: 1 });
    const event = db.raw.prepare("SELECT event_kind,before_snapshot_json,after_snapshot_json FROM kitchen_amendment_events").get() as Record<string, unknown>;
    assert.deepEqual({ ...event }, { event_kind: 'quantity_changed', before_snapshot_json: '{"quantity":1}', after_snapshot_json: '{"quantity":2}' });
    db.close();
  });
  it('rejects event updates and deletes', () => {
    const db = new TestDb(); seed(db); insertEvent(db);
    assert.throws(() => db.raw.prepare("UPDATE kitchen_amendment_events SET event_kind='line_removed'").run(), /append-only/);
    assert.throws(() => db.raw.prepare("DELETE FROM kitchen_amendment_events").run(), /append-only/);
    db.close();
  });
  it('rejects an event attached to a ticket from another order', () => {
    const db = new TestDb(); seed(db);
    db.raw.prepare("INSERT INTO orders(id,business_id,outlet_id,client_uuid,order_number,order_type,currency,subtotal_minor,tax_minor,discount_minor,total_minor,created_by) VALUES('other-order','biz','outlet','other-client','POS-2','takeaway','GMD',0,0,0,0,'manager')").run();
    db.raw.prepare("INSERT INTO kitchen_tickets(id,business_id,outlet_id,order_id,station) VALUES('other-ticket','biz','outlet','other-order','kitchen')").run();
    assert.throws(() => insertEvent(db, { ...baseEvent, id:'event-2', ticket_id:'other-ticket' }), /ticket must match/);
    db.close();
  });
  it('requires explicit before/after snapshots for each event kind', () => {
    const db = new TestDb(); seed(db);
    assert.throws(() => insertEvent(db, { ...baseEvent, event_kind:'line_added', before_snapshot_json:'{}' }), /CHECK constraint failed/);
    assert.throws(() => insertEvent(db, { ...baseEvent, event_kind:'order_details_changed', ticket_id:'ticket', order_line_id:'line' }), /CHECK constraint failed/);
    db.close();
  });
});
