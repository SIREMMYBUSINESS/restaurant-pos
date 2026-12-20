import type { OrderCorrection } from '../order-entry';
import { IndexedDbAmendmentOutbox, type AmendmentRecord, type AmendmentScope } from './amendment-outbox';

export type AmendmentSendResult = { state: 'accepted' | 'pending' | 'blocked'; message: string };
export async function sendClaimedAmendment(input:{
  apiBaseUrl:string; accessToken:string; pin:string; scope:AmendmentScope;
  record:AmendmentRecord; leaseToken:string; outbox:IndexedDbAmendmentOutbox;
  fetcher?:typeof fetch;
}):Promise<AmendmentSendResult>{
  if(!/^\d{6,12}$/.test(input.pin))throw new TypeError('Enter the existing 6–12 digit owner or manager PIN.');
  const a:OrderCorrection=input.record.amendment;
  const body={
    amendment_id:a.amendment_id,expected_revision:a.expected_revision,pin:input.pin,reason:a.reason,
    order_type:a.replacement.order_type,dining_table_id:a.replacement.dining_table_id,
    notes:a.replacement.notes,
    lines:a.replacement.lines.map(line=>({line_id:line.line_id,item_id:line.item_id,quantity:line.quantity,
      modifiers:line.modifiers.map(option=>option.id),notes:line.notes})),
  };
  const fetcher=input.fetcher??fetch;
  try{
    const response=await fetcher(input.apiBaseUrl.replace(/\/+$/,'')+'/orders/'+encodeURIComponent(a.order_id)+'/amendments',{
      method:'POST',cache:'no-store',
      headers:{authorization:'Bearer '+input.accessToken,'content-type':'application/json'},
      body:JSON.stringify(body),
    });
    const result=await response.json().catch(()=>({})) as {error?:string;status?:string;revision?:number};
    if(response.ok&&result.status==='accepted'){
      await input.outbox.markAccepted(input.scope,a.amendment_id,input.leaseToken,result);
      return {state:'accepted',message:'Correction accepted by the server'+(result.revision?'; revision '+result.revision:'')+'.'};
    }
    const message=typeof result.error==='string'?result.error:'Amendment request failed ('+response.status+').';
    const terminal=[400,401,403,404,409,422,429].includes(response.status);
    await input.outbox.recordFailure(input.scope,a.amendment_id,input.leaseToken,message,terminal);
    return {state:terminal?'blocked':'pending',message:terminal?message+' Refresh the order or resolve authorization before creating a new correction.':message+' It remains pending; retry with a freshly entered owner/manager PIN.'};
  }catch(error){
    const message=error instanceof Error?error.message:'Network request failed.';
    await input.outbox.recordFailure(input.scope,a.amendment_id,input.leaseToken,message,false);
    return {state:'pending',message:'Network unavailable. Correction remains pending; retry with a freshly entered owner/manager PIN.'};
  }
}
