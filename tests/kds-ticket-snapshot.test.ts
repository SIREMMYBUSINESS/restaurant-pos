import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import testCase from 'node:test';

testCase('KDS ticket instruction snapshots survive later saved-order projection edits', () => {
  const db=new DatabaseSync(':memory:');
  try{
    db.exec('PRAGMA foreign_keys=ON');
    for(const file of readdirSync(join(process.cwd(),'migrations')).filter(x=>x.endsWith('.sql')).sort())
      db.exec(readFileSync(join(process.cwd(),'migrations',file),'utf8'));
    const q=(sql:string,...values:unknown[])=>db.prepare(sql).run(...values as never[]);
    q("INSERT INTO businesses(id,name,slug) VALUES('b','Business','business')");
    q("INSERT INTO outlets(id,business_id,name,code) VALUES('o','b','Outlet','OUT')");
    q("INSERT INTO staff_users(id,business_id,display_name,role) VALUES('s','b','Manager','manager')");
    q("INSERT INTO menu_categories(id,business_id,name) VALUES('c','b','Food')");
    q("INSERT INTO menu_items(id,business_id,category_id,name,price_minor) VALUES('i','b','c','Burger',100)");
    q("INSERT INTO orders(id,business_id,outlet_id,client_uuid,order_number,order_type,status,currency,subtotal_minor,tax_minor,discount_minor,total_minor,created_by) VALUES('ord','b','o','client','POS-1','takeaway','submitted','GMD',100,0,0,100,'s')");
    q("INSERT INTO order_lines(id,business_id,order_id,item_id,item_name_snapshot,quantity,unit_price_minor,line_total_minor,preparation_station) VALUES('line','b','ord','i','Burger',1,100,100,'kitchen')");
    q("INSERT INTO kitchen_tickets(id,business_id,outlet_id,order_id,station) VALUES('ticket','b','o','ord','kitchen')");
    q("INSERT INTO kitchen_ticket_lines(business_id,ticket_id,order_line_id,quantity,item_name_snapshot,notes_snapshot,preparation_station_snapshot,modifiers_snapshot_json) VALUES('b','ticket','line',1,'Burger','No onion','kitchen','[]')");
    q("UPDATE order_lines SET item_name_snapshot='Corrected Burger',quantity=2,notes='Extra sauce' WHERE business_id='b' AND id='line'");
    const row=db.prepare("SELECT item_name_snapshot,quantity,notes_snapshot,preparation_station_snapshot,modifiers_snapshot_json FROM kitchen_ticket_lines WHERE business_id='b' AND ticket_id='ticket' AND order_line_id='line'").get() as Record<string,unknown>;
    assert.equal(row.item_name_snapshot,'Burger');
    assert.equal(row.quantity,1);
    assert.equal(row.notes_snapshot,'No onion');
    assert.equal(row.preparation_station_snapshot,'kitchen');
    assert.equal(row.modifiers_snapshot_json,'[]');
    assert.throws(()=>q("UPDATE kitchen_ticket_lines SET item_name_snapshot='rewritten' WHERE business_id='b' AND ticket_id='ticket' AND order_line_id='line'"),/immutable/);
  }finally{db.close();}
});
