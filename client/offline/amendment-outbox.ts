import type { OrderCorrection } from '../order-entry';
export type AmendmentScope = { businessId: string; outletId: string; deviceId: string };
export type AmendmentState = 'pending' | 'leased' | 'blocked' | 'accepted';
export type AmendmentRecord = { key:string; scopeKey:string; scope:AmendmentScope; amendment:OrderCorrection;
 state:AmendmentState; createdAt:number; updatedAt:number; attempts:number; nextAttemptAt:number;
 leaseToken?:string; leaseExpiresAt?:number; lastError?:string; serverResultJson?:string };
const DB_NAME='restaurant-pos-amendments', STORE='amendments', MAX_BYTES=256*1024;
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const scopeKey=(s:AmendmentScope)=>JSON.stringify([s.businessId,s.outletId,s.deviceId]);
const keyFor=(s:AmendmentScope,id:string)=>JSON.stringify([s.businessId,s.outletId,s.deviceId,id]);
function assertScope(s:AmendmentScope){for(const v of [s.businessId,s.outletId,s.deviceId])if(typeof v!=='string'||!v.trim()||v.length>128)throw new TypeError('business, outlet and device scope are required');}
function tx<T>(db:IDBDatabase,mode:IDBTransactionMode,work:(store:IDBObjectStore,done:(v:T)=>void,fail:(e:Error)=>void)=>void):Promise<T>{
 return new Promise((resolve,reject)=>{const t=db.transaction(STORE,mode);let result!:T;let error:Error|undefined;
 t.oncomplete=()=>resolve(result);t.onabort=()=>reject(error??t.error??new Error('amendment outbox transaction aborted'));
 t.onerror=()=>reject(error??t.error??new Error('amendment outbox transaction failed'));
 const fail=(e:Error)=>{error=e;t.abort();};try{work(t.objectStore(STORE),v=>{result=v;},fail);}catch(e){fail(e instanceof Error?e:new Error('amendment outbox failed'));}});
}
/** Durable, device-scoped queue. Local authorization never means server acceptance. */
export class IndexedDbAmendmentOutbox {
 private database?:IDBDatabase;
 constructor(private readonly factory:IDBFactory=indexedDB){}
 async open():Promise<void>{if(this.database)return;const r=this.factory.open(DB_NAME,1);
  r.onupgradeneeded=()=>{if(!r.result.objectStoreNames.contains(STORE)){const s=r.result.createObjectStore(STORE,{keyPath:'key'});s.createIndex('scopeKey','scopeKey',{unique:false});}};
  this.database=await new Promise((resolve,reject)=>{r.onsuccess=()=>resolve(r.result);r.onerror=()=>reject(r.error??new Error('could not open amendment outbox'));r.onblocked=()=>reject(new Error('amendment outbox upgrade blocked'));});
  this.database.onversionchange=()=>{this.database?.close();this.database=undefined;};}
 close():void{this.database?.close();this.database=undefined;}
 private db():IDBDatabase{if(!this.database)throw new Error('amendment outbox is not open');return this.database;}
 async enqueue(scope:AmendmentScope,amendment:OrderCorrection,now=Date.now()):Promise<AmendmentRecord>{
  assertScope(scope);
  if(!uuid.test(amendment.amendment_id)||!amendment.order_id||amendment.order_id.length>128||!Number.isSafeInteger(amendment.expected_revision)||amendment.expected_revision<1||amendment.sync_state!=='pending_sync'||!['owner','manager'].includes(amendment.authorized_role)||!amendment.authorized_by||typeof amendment.reason!=='string'||!amendment.reason.trim()||amendment.reason.length>500||!Number.isFinite(Date.parse(amendment.authorized_at)))throw new TypeError('amendment is invalid or is not pending server acceptance');
  const json=JSON.stringify(amendment);if(new TextEncoder().encode(json).byteLength>MAX_BYTES)throw new RangeError('amendment exceeds offline storage limit');
  const row:AmendmentRecord={key:keyFor(scope,amendment.amendment_id),scopeKey:scopeKey(scope),scope:structuredClone(scope),amendment:structuredClone(amendment),state:'pending',createdAt:now,updatedAt:now,attempts:0,nextAttemptAt:now};
  return tx(this.db(),'readwrite',(s,done,fail)=>{const r=s.get(row.key);r.onsuccess=()=>{const old=r.result as AmendmentRecord|undefined;if(old){if(JSON.stringify(old.amendment)!==json)return fail(new Error('amendment ID already exists with a different payload'));return done(old);}s.add(row);done(row);};});
 }
 async claimNext(scope:AmendmentScope,leaseToken:string,now=Date.now(),leaseMs=30_000):Promise<AmendmentRecord|null>{
  assertScope(scope);if(!leaseToken||leaseToken.length>128||!Number.isFinite(leaseMs)||leaseMs<1000)throw new TypeError('lease is invalid');
  return tx(this.db(),'readwrite',(s,done)=>{const r=s.index('scopeKey').getAll(scopeKey(scope));r.onsuccess=()=>{const rows=r.result as AmendmentRecord[];const row=rows.filter(x=>(x.state==='pending'&&x.nextAttemptAt<=now)||(x.state==='leased'&&(x.leaseExpiresAt??0)<=now)).sort((a,b)=>a.createdAt-b.createdAt||a.amendment.amendment_id.localeCompare(b.amendment.amendment_id))[0];if(!row)return done(null);const claimed={...row,state:'leased' as const,leaseToken,leaseExpiresAt:now+leaseMs,updatedAt:now};s.put(claimed);done(claimed);};});
 }
 async markAccepted(scope:AmendmentScope,id:string,token:string,result:unknown,now=Date.now()):Promise<void>{
  const json=JSON.stringify(result);if(new TextEncoder().encode(json).byteLength>MAX_BYTES)throw new RangeError('server result too large');
  await this.updateLeased(scope,id,token,row=>({...row,state:'accepted',updatedAt:now,serverResultJson:json,leaseToken:undefined,leaseExpiresAt:undefined,lastError:undefined}));
 }
 async recordFailure(scope:AmendmentScope,id:string,token:string,message:string,terminal:boolean,now=Date.now()):Promise<void>{
  await this.updateLeased(scope,id,token,row=>({...row,state:terminal?'blocked':'pending',attempts:row.attempts+1,updatedAt:now,nextAttemptAt:terminal?row.nextAttemptAt:now+Math.min(300000,1000*2**Math.min(row.attempts,8)),lastError:message.slice(0,500),leaseToken:undefined,leaseExpiresAt:undefined}));
 }
 async list(scope:AmendmentScope):Promise<AmendmentRecord[]>{assertScope(scope);return tx(this.db(),'readonly',(s,done)=>{const r=s.index('scopeKey').getAll(scopeKey(scope));r.onsuccess=()=>done((r.result as AmendmentRecord[]).sort((a,b)=>a.createdAt-b.createdAt));});}
 private async updateLeased(scope:AmendmentScope,id:string,token:string,update:(r:AmendmentRecord)=>AmendmentRecord):Promise<void>{
  assertScope(scope);await tx(this.db(),'readwrite',(s,done,fail)=>{const r=s.get(keyFor(scope,id));r.onsuccess=()=>{const row=r.result as AmendmentRecord|undefined;if(!row)return fail(new Error('amendment not found'));if(row.state!=='leased'||row.leaseToken!==token)return fail(new Error('amendment lease lost'));s.put(update(row));done(undefined);};});
 }
}
