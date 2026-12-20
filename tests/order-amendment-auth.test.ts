import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { hashStaffPin } from '../src/auth';
import { reauthorizeSavedOrderAmendment } from '../src/order-amendment-auth';
import type { AuthPrincipal } from '../src/auth';

class Statement {
  private values: unknown[] = [];
  constructor(private db: DatabaseSync, private sql: string) {}
  bind(...values: unknown[]) { this.values = values; return this; }
  async first<T>() { return (this.db.prepare(this.sql).get(...this.values as never[]) ?? null) as T | null; }
  async run() { const r = this.db.prepare(this.sql).run(...this.values as never[]); return { success: true, meta: { changes: Number(r.changes) } }; }
}
class TestDb {
  raw = new DatabaseSync(':memory:');
  constructor() {
    this.raw.exec('PRAGMA foreign_keys=ON');
    for (const file of readdirSync(join(process.cwd(),'migrations')).filter((f) => f.endsWith('.sql')).sort()) {
      this.raw.exec(readFileSync(join(process.cwd(),'migrations',file),'utf8'));
    }
  }
  prepare(sql: string) { return new Statement(this.raw,sql); }
}
const principal: AuthPrincipal = {
  businessId:'biz', staffUserId:'staff', outletId:'outlet', sessionId:'session',
  deviceId:'device', role:'manager', displayName:'Manager',
};
function seed(db: TestDb) {
  const q = (sql: string, ...v: unknown[]) => db.raw.prepare(sql).run(...v as never[]);
  q("INSERT INTO businesses(id,name,slug) VALUES('biz','Test','test')");
  q("INSERT INTO outlets(id,business_id,name,code) VALUES('outlet','biz','Main','MAIN')");
  q("INSERT INTO staff_users(id,business_id,display_name,role,pin_hash) VALUES('staff','biz','Manager','manager',?)", 'PIN_HASH');
  q("INSERT INTO staff_outlet_access(business_id,staff_user_id,outlet_id) VALUES('biz','staff','outlet')");
  q("INSERT INTO pos_devices(id,business_id,outlet_id,staff_user_id,device_label) VALUES('device','biz','outlet','staff','Register')");
}
describe('online saved-order amendment PIN reauthorization', () => {
  it('accepts only a current owner/manager PIN on the authenticated, active device', async () => {
    const db = new TestDb();
    const encoded = await hashStaffPin('481592');
    db.raw.prepare("UPDATE staff_users SET pin_hash=? WHERE id='staff'").run(encoded);
    const result = await reauthorizeSavedOrderAmendment(db as unknown as D1Database, principal, '481592');
    assert.equal(result.authorized, true);
    if (result.authorized) assert.equal(result.actorRole, 'manager');
    db.raw.close();
  });
  it('rejects a stale session role if the current staff role is no longer manager/owner', async () => {
    const db = new TestDb(); seed(db);
    const encoded = await hashStaffPin('481592');
    db.raw.prepare("UPDATE staff_users SET pin_hash=?,role='cashier' WHERE id='staff'").run(encoded);
    const result = await reauthorizeSavedOrderAmendment(db as unknown as D1Database, principal, '481592');
    assert.deepEqual(result, { authorized:false, reason:'not_authorized' });
    db.raw.close();
  });
  it('persists a five-failure lockout and clears it after successful reauthorization', async () => {
    const db = new TestDb(); seed(db);
    const encoded = await hashStaffPin('481592');
    db.raw.prepare("UPDATE staff_users SET pin_hash=? WHERE id='staff'").run(encoded);
    const base = '2026-12-20T12:00:00.000Z';
    for (let i=0;i<5;i++) {
      const result = await reauthorizeSavedOrderAmendment(db as unknown as D1Database, principal, '000000', new Date(Date.parse(base)+i*1000).toISOString());
      assert.equal(result.authorized, false);
    }
    const locked = await reauthorizeSavedOrderAmendment(db as unknown as D1Database, principal, '481592', '2026-12-20T12:00:06.000Z');
    assert.deepEqual(locked, { authorized:false, reason:'locked' });
    const unlocked = await reauthorizeSavedOrderAmendment(db as unknown as D1Database, principal, '481592', '2026-12-20T12:16:00.000Z');
    assert.equal(unlocked.authorized, true);
    db.raw.close();
  });
  it('fails closed without a device-bound authenticated session', async () => {
    const db = new TestDb();
    const result = await reauthorizeSavedOrderAmendment(db as unknown as D1Database, {...principal,deviceId:null}, '481592');
    assert.deepEqual(result, { authorized:false, reason:'device_required' });
    db.raw.close();
  });
});
