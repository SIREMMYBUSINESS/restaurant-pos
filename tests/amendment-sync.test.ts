import test from 'node:test';
import assert from 'node:assert/strict';
import { indexedDB } from 'fake-indexeddb';
import { IndexedDbAmendmentOutbox } from '../client/offline/amendment-outbox';
import { sendClaimedAmendment } from '../client/offline/amendment-sync';
import type { OrderCorrection } from '../client/order-entry';

const scope={businessId:'biz',outletId:'outlet',deviceId:'device'};
function make():OrderCorrection{return {
 amendment_id:'11111111-1111-4111-8111-111111111111',order_id:'order-1',expected_revision:4,
 correction_type:'replace_order',replacement:{order_type:'takeaway',dining_table_id:null,notes:'No onions',
 lines:[{line_id:'line-1',item_id:'rice',item_name:'Jollof Rice',quantity:2,unit_price_minor:500,
 modifiers:[{id:'modifier-1',group_id:'group-1',name:'Extra pepper',price_delta_minor:50}],notes:'No onions'}]},
 authorized_by:'manager-1',authorized_role:'manager',authorized_at:'2026-12-20T12:00:00.000Z',
 reason:'Customer requested a correction',authorization_mode:'online',sync_state:'pending_sync',
};}
async function queue(){const factory={open:(n:string,v?:number)=>indexedDB.open(n+'-'+crypto.randomUUID(),v)} as IDBFactory;
 const outbox=new IndexedDbAmendmentOutbox(factory);await outbox.open();const record=await outbox.enqueue(scope,make());
 const lease='lease-'+crypto.randomUUID();const claimed=await outbox.claimNext(scope,lease);assert.ok(claimed);return {outbox,record:claimed,lease};}

test('sender posts stable amendment ID and maps the full replacement without persisting the PIN',async()=>{
 const q=await queue();let sent:Record<string,unknown>|undefined;
 const result=await sendClaimedAmendment({apiBaseUrl:'https://pos.example',accessToken:'bearer',pin:'481592',
 scope,record:q.record,leaseToken:q.lease,outbox:q.outbox,fetcher:async(_url,init)=>{
  sent=JSON.parse(String(init?.body));return new Response(JSON.stringify({status:'accepted',revision:5}),{status:201});
 }});
 assert.equal(result.state,'accepted');assert.equal(sent?.amendment_id,q.record.amendment.amendment_id);
 assert.equal(sent?.expected_revision,4);assert.equal(sent?.pin,'481592');
 assert.equal((await q.outbox.list(scope))[0].state,'accepted');
 assert.equal(JSON.stringify((await q.outbox.list(scope))[0]).includes('481592'),false);
 q.outbox.close();
});

test('network failure retains a pending amendment for a fresh-PIN manual retry',async()=>{
 const q=await queue();
 const result=await sendClaimedAmendment({apiBaseUrl:'https://pos.example',accessToken:'bearer',pin:'481592',
 scope,record:q.record,leaseToken:q.lease,outbox:q.outbox,fetcher:async()=>{throw new Error('offline');}});
 assert.equal(result.state,'pending');assert.match(result.message,/freshly entered/);
 assert.equal((await q.outbox.list(scope))[0].state,'pending');
 assert.equal(JSON.stringify((await q.outbox.list(scope))[0]).includes('481592'),false);
 q.outbox.close();
});

test('stale revision is blocked and not automatically replayed',async()=>{
 const q=await queue();
 const result=await sendClaimedAmendment({apiBaseUrl:'https://pos.example',accessToken:'bearer',pin:'481592',
 scope,record:q.record,leaseToken:q.lease,outbox:q.outbox,fetcher:async()=>new Response(JSON.stringify({error:'order revision is stale'}),{status:409})});
 assert.equal(result.state,'blocked');assert.equal((await q.outbox.list(scope))[0].state,'blocked');
 q.outbox.close();
});
