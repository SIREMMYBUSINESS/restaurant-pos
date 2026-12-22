import test from 'node:test';
import assert from 'node:assert/strict';
import { ProposalReconnectSync, flushPendingProposals } from '../client/offline/proposal-sync';
import type { ProposalRecord, ProposalScope } from '../client/offline/proposal-outbox';

const scope:ProposalScope={businessId:'biz',outletId:'outlet',deviceId:'terminal'};
const proposal=(id:string,state:ProposalRecord['state']):ProposalRecord=>({
 key:id,scopeKey:'scope',scope,proposal:{
  proposal_uuid:id,order_id:'order-1',expected_revision:4,reason:'Customer requested correction',
  order_type:'dine_in',dining_table_id:'T4',notes:null,
  lines:[{line_id:'line-1',item_id:'item-1',quantity:2,modifiers:['modifier-1'],notes:null}],
 },state,createdAt:1,updatedAt:1,
});

test('reconnect flush submits only draft and pending rows with unchanged proposal identity and payload',async()=>{
 const pending=proposal('11111111-1111-4111-8111-111111111111','pending_sync');
 const draft=proposal('22222222-2222-4222-8222-222222222222','draft');
 const rows=[pending,draft,proposal('33333333-3333-4333-8333-333333333333','awaiting_manager'),
  proposal('44444444-4444-4444-8444-444444444444','accepted'),proposal('55555555-5555-4555-8555-555555555555','blocked')];
 const sent:ProposalRecord[]=[];
 const count=await flushPendingProposals({list:async()=>rows},scope,async row=>{sent.push(row);});
 assert.equal(count,2);assert.deepEqual(sent.map(row=>row.proposal.proposal_uuid),[pending.proposal.proposal_uuid,draft.proposal.proposal_uuid]);
 assert.equal(JSON.stringify(sent[0].proposal),JSON.stringify(pending.proposal));
 assert.equal(JSON.stringify(sent[1].proposal),JSON.stringify(draft.proposal));
});

test('reconnect and resume events trigger a single in-flight flush',async()=>{
 const events=new EventTarget();let calls=0;let release!:()=>void;
 const waiting=new Promise<void>(resolve=>{release=resolve;});
 const sync=new ProposalReconnectSync(events,async()=>{calls+=1;await waiting;});
 sync.start();
 await Promise.resolve();await Promise.resolve();
 events.dispatchEvent(new Event('online'));events.dispatchEvent(new Event('pageshow'));
 await Promise.resolve();assert.equal(calls,1);
 release();await sync.flushNow();assert.equal(calls,1);
 events.dispatchEvent(new Event('online'));await Promise.resolve();await Promise.resolve();assert.equal(calls,2);
 sync.stop();events.dispatchEvent(new Event('online'));await Promise.resolve();assert.equal(calls,2);
});

test('stop removes reconnect listeners and start is idempotent',async()=>{
 const events=new EventTarget();let calls=0;
 const sync=new ProposalReconnectSync(events,async()=>{calls+=1;});
 sync.start();sync.start();await sync.flushNow();assert.equal(calls,1);
 sync.stop();events.dispatchEvent(new Event('pageshow'));await Promise.resolve();assert.equal(calls,1);
});

test('proposal HTTP failures block permanent client errors but retry throttling and server failures', async () => {
 const { isTerminalProposalHttpStatus } = await import('../client/offline/proposal-sync');
 for (const status of [400,401,403,404,409,422]) assert.equal(isTerminalProposalHttpStatus(status),true);
 for (const status of [408,425,429,500,502,503]) assert.equal(isTerminalProposalHttpStatus(status),false);
 assert.equal(isTerminalProposalHttpStatus(200),false);
});
