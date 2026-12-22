export type ProposalLine = {
  line_id?: string;
  item_id: string;
  quantity: number;
  modifiers: string[];
  notes: string | null;
};
export type AmendmentProposalDraft = {
  proposal_uuid: string;
  order_id: string;
  expected_revision: number;
  reason: string;
  order_type: 'dine_in' | 'takeaway' | 'delivery';
  dining_table_id: string | null;
  notes: string | null;
  lines: ProposalLine[];
};
export type ProposalLifecycle = 'draft' | 'pending_sync' | 'blocked' | 'awaiting_manager' | 'accepted' | 'rejected' | 'expired' | 'stale' | 'cancelled';
export type ProposalScope = {businessId:string;outletId:string;deviceId:string};
export type ProposalRecord = {
  key:string;scopeKey:string;scope:ProposalScope;proposal:AmendmentProposalDraft;
  state:ProposalLifecycle;createdAt:number;updatedAt:number;
  serverProposalId?:string;expiresAt?:string;lastError?:string;decisionAt?:string;
};
const DB_NAME='restaurant-pos-proposals',STORE='proposals',MAX_BYTES=256*1024;
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const scopeKey=(s:ProposalScope)=>JSON.stringify([s.businessId,s.outletId,s.deviceId]);
const keyFor=(s:ProposalScope,id:string)=>JSON.stringify([s.businessId,s.outletId,s.deviceId,id]);
function assertScope(s:ProposalScope){for(const v of [s.businessId,s.outletId,s.deviceId])if(typeof v!=='string'||!v.trim()||v.length>128)throw new TypeError('proposal business, outlet and device scope are required');}
function tx<T>(db:IDBDatabase,mode:IDBTransactionMode,work:(store:IDBObjectStore,done:(v:T)=>void,fail:(e:Error)=>void)=>void):Promise<T>{
 return new Promise((resolve,reject)=>{const t=db.transaction(STORE,mode);let result!:T;let error:Error|undefined;
 t.oncomplete=()=>resolve(result);t.onabort=()=>reject(error??t.error??new Error('proposal outbox transaction aborted'));
 t.onerror=()=>reject(error??t.error??new Error('proposal outbox transaction failed'));
 const fail=(e:Error)=>{error=e;t.abort();};try{work(t.objectStore(STORE),v=>{result=v;},fail);}catch(e){fail(e instanceof Error?e:new Error('proposal outbox failed'));}});
}
/** Stores only waiter-authored proposal data; never stores a PIN or authorization proof. */
export class IndexedDbProposalOutbox {
 private database?:IDBDatabase;
 constructor(private readonly factory:IDBFactory=indexedDB){}
 async open():Promise<void>{if(this.database)return;const r=this.factory.open(DB_NAME,1);
  r.onupgradeneeded=()=>{if(!r.result.objectStoreNames.contains(STORE)){const s=r.result.createObjectStore(STORE,{keyPath:'key'});s.createIndex('scopeKey','scopeKey',{unique:false});}};
  this.database=await new Promise((resolve,reject)=>{r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error??new Error('could not open proposal outbox'));r.onblocked=()=>reject(new Error('proposal outbox upgrade blocked'));});
  this.database.onversionchange=()=>{this.database?.close();this.database=undefined;};}
 close():void{this.database?.close();this.database=undefined;}
 private db():IDBDatabase{if(!this.database)throw new Error('proposal outbox is not open');return this.database;}
 async enqueue(scope:ProposalScope,proposal:AmendmentProposalDraft,now=Date.now()):Promise<ProposalRecord>{
  assertScope(scope);
  if(!uuid.test(proposal.proposal_uuid)||!proposal.order_id||!Number.isSafeInteger(proposal.expected_revision)||proposal.expected_revision<1||
    !proposal.reason.trim()||proposal.reason.length>500||!Array.isArray(proposal.lines)||proposal.lines.length<1||proposal.lines.length>100)
    throw new TypeError('proposal draft is invalid');
  const json=JSON.stringify(proposal);if(new TextEncoder().encode(json).byteLength>MAX_BYTES)throw new RangeError('proposal exceeds local storage limit');
  const row:ProposalRecord={key:keyFor(scope,proposal.proposal_uuid),scopeKey:scopeKey(scope),scope:structuredClone(scope),
    proposal:structuredClone(proposal),state:'draft',createdAt:now,updatedAt:now};
  return tx(this.db(),'readwrite',(s,done,fail)=>{const r=s.get(row.key);r.onsuccess=()=>{const old=r.result as ProposalRecord|undefined;
    if(old){if(JSON.stringify(old.proposal)!==json)return fail(new Error('proposal UUID already exists with a different payload'));return done(old);}
    s.add(row);done(row);};});
 }
 async markPendingSync(scope:ProposalScope,id:string,error?:string,now=Date.now()):Promise<void>{
  await this.update(scope,id,row=>({...row,state:'pending_sync',updatedAt:now,lastError:error?.slice(0,500)}));
 }
 async markBlocked(scope:ProposalScope,id:string,error:string,now=Date.now()):Promise<void>{
  await this.update(scope,id,row=>({...row,state:'blocked',updatedAt:now,lastError:error.slice(0,500)}));
 }
 async markServerState(scope:ProposalScope,id:string,input:{state:Exclude<ProposalLifecycle,'draft'|'pending_sync'|'blocked'>;serverProposalId?:string;expiresAt?:string;decisionAt?:string},now=Date.now()):Promise<void>{
  await this.update(scope,id,row=>({...row,state:input.state,updatedAt:now,serverProposalId:input.serverProposalId??row.serverProposalId,
    expiresAt:input.expiresAt??row.expiresAt,decisionAt:input.decisionAt??row.decisionAt,lastError:undefined}));
 }
 async list(scope:ProposalScope):Promise<ProposalRecord[]>{assertScope(scope);return tx(this.db(),'readonly',(s,done)=>{const r=s.index('scopeKey').getAll(scopeKey(scope));r.onsuccess=()=>done((r.result as ProposalRecord[]).sort((a,b)=>a.createdAt-b.createdAt));});}
 private async update(scope:ProposalScope,id:string,fn:(row:ProposalRecord)=>ProposalRecord):Promise<void>{
  assertScope(scope);await tx(this.db(),'readwrite',(s,done,fail)=>{const r=s.get(keyFor(scope,id));r.onsuccess=()=>{const row=r.result as ProposalRecord|undefined;
    if(!row)return fail(new Error('proposal not found'));s.put(fn(row));done(undefined);};});
 }
}
