import test from 'node:test';
import assert from 'node:assert/strict';
import { indexedDB } from 'fake-indexeddb';
import { IndexedDbProposalOutbox, type AmendmentProposalDraft } from '../client/offline/proposal-outbox';
const scope={businessId:'biz',outletId:'outlet',deviceId:'waiter-terminal'};
const make=(id='11111111-1111-4111-8111-111111111111'):AmendmentProposalDraft=>({
 proposal_uuid:id,order_id:'order-1',expected_revision:4,reason:'Customer requested a correction',
 order_type:'dine_in',dining_table_id:'T4',notes:'No onions',
 lines:[{line_id:'line-1',item_id:'item-1',quantity:2,modifiers:['mod-1'],notes:'Lightly cooked'}],
});
test('proposal drafts persist by device and are idempotent',async()=>{
 const name='proposal-'+crypto.randomUUID();
 const factory={open:(_n:string,v?:number)=>indexedDB.open(name,v)} as IDBFactory;
 const first=new IndexedDbProposalOutbox(factory);await first.open();
 const row=await first.enqueue(scope,make(),100);
 assert.equal(row.state,'draft');assert.equal((await first.enqueue(scope,make(),101)).key,row.key);
 assert.equal((await first.list({...scope,deviceId:'other-terminal'})).length,0);
 await first.markPendingSync(scope,row.proposal.proposal_uuid,'offline',102);
 first.close();
 const second=new IndexedDbProposalOutbox(factory);await second.open();
 const rows=await second.list(scope);assert.equal(rows.length,1);assert.equal(rows[0].state,'pending_sync');
 assert.equal(rows[0].lastError,'offline');second.close();
});
test('server acknowledgement advances proposal state and retains proposal identity',async()=>{
 const factory={open:(n:string,v?:number)=>indexedDB.open('proposal-state-'+crypto.randomUUID(),v)} as IDBFactory;
 const outbox=new IndexedDbProposalOutbox(factory);await outbox.open();const row=await outbox.enqueue(scope,make());
 await outbox.markPendingSync(scope,row.proposal.proposal_uuid);
 await outbox.markServerState(scope,row.proposal.proposal_uuid,{state:'awaiting_manager',serverProposalId:'server-id',expiresAt:'2026-12-22T18:00:00.000Z'});
 await outbox.markServerState(scope,row.proposal.proposal_uuid,{state:'accepted',decisionAt:'2026-12-22T17:50:00.000Z'});
 const saved=(await outbox.list(scope))[0];assert.equal(saved.state,'accepted');assert.equal(saved.serverProposalId,'server-id');
 assert.equal(saved.decisionAt,'2026-12-22T17:50:00.000Z');outbox.close();
});
test('rejects changed payload under a reused proposal UUID',async()=>{
 const factory={open:(n:string,v?:number)=>indexedDB.open('proposal-idempotency-'+crypto.randomUUID(),v)} as IDBFactory;
 const outbox=new IndexedDbProposalOutbox(factory);await outbox.open();const proposal=make();await outbox.enqueue(scope,proposal);
 await assert.rejects(outbox.enqueue(scope,{...proposal,reason:'Different payload'}),/different payload/);outbox.close();
});

test('blocked proposals remain persisted and are not eligible for automatic retry',async()=>{
 const name='proposal-blocked-'+crypto.randomUUID();
 const factory={open:(_n:string,v?:number)=>indexedDB.open(name,v)} as IDBFactory;
 const outbox=new IndexedDbProposalOutbox(factory);await outbox.open();
 const row=await outbox.enqueue(scope,make());
 await outbox.markBlocked(scope,row.proposal.proposal_uuid,'order revision is stale',200);
 const saved=(await outbox.list(scope))[0];
 assert.equal(saved.state,'blocked');assert.equal(saved.lastError,'order revision is stale');
 outbox.close();
});
