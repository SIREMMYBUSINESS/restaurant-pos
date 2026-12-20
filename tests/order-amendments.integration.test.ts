import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { Hono } from 'hono';
import { hashStaffPin } from '../src/auth';
import { registerOrderAmendmentRoutes } from '../src/order-amendments';
import type { AuthEnv } from '../src/auth';

class TestStatement {
  private values: unknown[]=[];
  constructor(private db:DatabaseSync,private sql:string){}
  bind(...values:unknown[]){this.values=values;return this;}
  async first<T>(){return (this.db.prepare(this.sql).get(...this.values as never[])??null) as T|null;}
  async all<T>(){return {results:this.db.prepare(this.sql).all(...this.values as never[]) as T[]};}
  async run(){const r=this.db.prepare(this.sql).run(...this.values as never[]);return {success:true,meta:{changes:Number(r.changes)}};}
}
class TestDb {
  raw=new DatabaseSync(':memory:');
  constructor(){
    this.raw.exec('PRAGMA foreign_keys=ON');
    for(const file of readdirSync(join(process.cwd(),'migrations')).filter(x=>x.endsWith('.sql')).sort())
      this.raw.exec(readFileSync(join(process.cwd(),'migrations',file),'utf8'));
  }
  prepare(sql:string){return new TestStatement(this.raw,sql);}
  async batch(statements:TestStatement[]){
    this.raw.exec('BEGIN IMMEDIATE');
    try{const results=[];for(const statement of statements)results.push(await statement.run());this.raw.exec('COMMIT');return results;}
    catch(error){this.raw.exec('ROLLBACK');throw error;}
  }
  close(){this.raw.close();}
}
const TOKEN='a'.repeat(64);
const AMENDMENT='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
async function fixture(){
  const db=new TestDb(),q=(sql:string,...v:unknown[])=>db.raw.prepare(sql).run(...v as never[]);
  const pinHash=await hashStaffPin('481592');
  const tokenHash=createHash('sha256').update(TOKEN).digest('hex');
  q("INSERT INTO businesses(id,name,slug) VALUES('biz','Restaurant','restaurant')");
  q("INSERT INTO outlets(id,business_id,name,code) VALUES('outlet','biz','Main','MAIN')");
  q("INSERT INTO staff_users(id,business_id,display_name,role,pin_hash) VALUES('manager','biz','Floor Manager','manager',?)",pinHash);
  q("INSERT INTO staff_outlet_access(business_id,staff_user_id,outlet_id) VALUES('biz','manager','outlet')");
  q("INSERT INTO pos_devices(id,business_id,outlet_id,staff_user_id,device_label) VALUES('device','biz','outlet','manager','POS')");
  q("INSERT INTO auth_sessions(id,business_id,staff_user_id,outlet_id,device_id,token_hash,expires_at) VALUES('session','biz','manager','outlet','device',?,'2099-01-01T00:00:00.000Z')",tokenHash);
  q("INSERT INTO menu_categories(id,business_id,name) VALUES('food','biz','Food')");
  q("INSERT INTO menu_items(id,business_id,category_id,name,price_minor) VALUES('rice','biz','food','Jollof Rice',500)");
  q("INSERT INTO orders(id,business_id,outlet_id,client_uuid,order_number,order_type,status,currency,subtotal_minor,tax_minor,discount_minor,total_minor,notes,created_by) VALUES('order','biz','outlet','client','POS-1','takeaway','submitted','GMD',1000,0,0,1000,NULL,'manager')");
  q("INSERT INTO order_lines(id,business_id,order_id,item_id,item_name_snapshot,quantity,unit_price_minor,line_total_minor,preparation_station,notes,tax_name_snapshot) VALUES('line','biz','order','rice','Jollof Rice',2,500,1000,'kitchen',NULL,'VAT')");
  q("INSERT INTO kitchen_tickets(id,business_id,outlet_id,order_id,station,status) VALUES('ticket','biz','outlet','order','kitchen','queued')");
  q("INSERT INTO kitchen_ticket_lines(business_id,ticket_id,order_line_id,quantity,item_name_snapshot,notes_snapshot,preparation_station_snapshot,modifiers_snapshot_json) VALUES('biz','ticket','line',2,'Jollof Rice',NULL,'kitchen','[]')");
  const app=new Hono<AuthEnv>();registerOrderAmendmentRoutes(app);
  return {db,app,env:{DB:db as unknown as D1Database}};
}
function post(f:Awaited<ReturnType<typeof fixture>>,body:unknown){
  return f.app.request('/orders/order/amendments',{method:'POST',
    headers:{authorization:'Bearer '+TOKEN,'content-type':'application/json'},body:JSON.stringify(body)},f.env);
}
describe('transactional saved-order amendment API',()=>{
  it('re-verifies manager PIN, reprices, advances revision and emits immutable KDS correction events atomically',async()=>{
    const f=await fixture();
    try{
      const body={amendment_id:AMENDMENT,expected_revision:1,pin:'481592',reason:'Customer requested one extra portion',
        lines:[{line_id:'line',item_id:'rice',quantity:3,modifiers:[],notes:'Less spicy'}]};
      const response=await post(f,body);
      assert.equal(response.status,201);
      const result=await response.json() as {revision:number;total_minor:number;status:string};
      assert.equal(result.revision,2);assert.equal(result.total_minor,1500);assert.equal(result.status,'accepted');
      const order=f.db.raw.prepare("SELECT revision_number,total_minor FROM orders WHERE id='order'").get() as {revision_number:number;total_minor:number};
      assert.equal(order.revision_number,2);assert.equal(order.total_minor,1500);
      const event=f.db.raw.prepare("SELECT event_kind,before_snapshot_json,after_snapshot_json FROM kitchen_amendment_events WHERE order_id='order'").get() as {event_kind:string;before_snapshot_json:string;after_snapshot_json:string};
      assert.equal(event.event_kind,'quantity_changed');
      assert.equal(JSON.parse(event.before_snapshot_json).quantity,2);
      assert.equal(JSON.parse(event.after_snapshot_json).quantity,3);
      const original=f.db.raw.prepare("SELECT quantity,item_name_snapshot FROM kitchen_ticket_lines WHERE ticket_id='ticket'").get() as {quantity:number;item_name_snapshot:string};
      assert.equal(original.quantity,2);assert.equal(original.item_name_snapshot,'Jollof Rice');
      assert.equal(Number(f.db.raw.prepare("SELECT COUNT(*) AS n FROM order_amendments").get()?.n),1);
      assert.equal(Number(f.db.raw.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE event_type='order.amended'").get()?.n),1);
      const replay=await post(f,body);assert.equal(replay.status,200);
      assert.equal((await replay.json() as {replayed:boolean}).replayed,true);
      assert.equal(Number(f.db.raw.prepare("SELECT COUNT(*) AS n FROM order_amendments").get()?.n),1);
    }finally{f.db.close();}
  });
  it('rejects an invalid manager PIN and does not write any amendment records',async()=>{
    const f=await fixture();
    try{
      const response=await post(f,{amendment_id:AMENDMENT,expected_revision:1,pin:'000000',reason:'Correction',
        lines:[{line_id:'line',item_id:'rice',quantity:1}]});
      assert.equal(response.status,403);
      assert.equal(Number(f.db.raw.prepare('SELECT COUNT(*) AS n FROM order_amendments').get()?.n),0);
      assert.equal(Number(f.db.raw.prepare('SELECT revision_number FROM orders WHERE id=\'order\'').get()?.revision_number),1);
    }finally{f.db.close();}
  });
  it('rejects recorded payments even with a valid manager PIN',async()=>{
    const f=await fixture();
    try{
      f.db.raw.prepare("INSERT INTO payments(id,business_id,order_id,amount_minor,currency,method,status,idempotency_key,received_by) VALUES('payment','biz','order',100,'GMD','cash','recorded','payment-key','manager')").run();
      const response=await post(f,{amendment_id:AMENDMENT,expected_revision:1,pin:'481592',reason:'Correction',
        lines:[{line_id:'line',item_id:'rice',quantity:1}]});
      assert.equal(response.status,409);
      assert.equal(Number(f.db.raw.prepare('SELECT COUNT(*) AS n FROM order_amendments').get()?.n),0);
    }finally{f.db.close();}
  });
  it('rejects an issued receipt even with a valid manager PIN',async()=>{
    const f=await fixture();
    try{
      f.db.raw.prepare(`INSERT INTO receipt_issuances
        (id,business_id,outlet_id,order_id,receipt_number,receipt_kind,snapshot_json)
        VALUES ('receipt','biz','outlet','order','R-1','sale','{}')`).run();
      const response=await post(f,{amendment_id:AMENDMENT,expected_revision:1,pin:'481592',reason:'Correction',
        lines:[{line_id:'line',item_id:'rice',quantity:1}]});
      assert.equal(response.status,409);
      assert.equal(Number(f.db.raw.prepare('SELECT COUNT(*) AS n FROM order_amendments').get()?.n),0);
    }finally{f.db.close();}
  });

});
