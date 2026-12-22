import { Hono, type Context } from 'hono';
import { authenticate, type AuthEnv, type AuthPrincipal } from './auth';
import { reauthorizeSavedOrderAmendment } from './order-amendment-auth';
import { calculateOrderTax } from './tax';

type AmendmentLineInput = { line_id?: string; item_id?: string; quantity?: number; modifiers?: string[]; notes?: string | null };
export type AmendmentBody = {
  amendment_id?: string; expected_revision?: number; pin?: string; reason?: string;
  order_type?: 'dine_in'|'takeaway'|'delivery'; dining_table_id?: string|null; notes?: string|null;
  lines?: AmendmentLineInput[];
};
type ExistingLine = {
  id:string; item_id:string; item_name_snapshot:string; sku_snapshot:string|null; quantity:number;
  unit_price_minor:number; tax_rate_bps:number; line_total_minor:number; preparation_station:string;
  notes:string|null; tax_name_snapshot:string;
};
type Item = {id:string;name:string;sku:string|null;price_minor:number;tax_rate_bps:number;tax_name:string;
  tax_rate_override_bps:number|null;preparation_station:'kitchen'|'bar'|'other';active:number;category_id:string};
type Modifier = {id:string;group_id:string;name:string;price_delta_minor:number;min_select:number;max_select:number;required:number};
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const enc = new TextEncoder();
async function digest(value:string) {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256',enc.encode(value)));
  return [...bytes].map(v=>v.toString(16).padStart(2,'0')).join('');
}
function fail(c:Context<AuthEnv>,status:400|401|403|404|409|422|429,error:string){return c.json({error},status);}
export function normalizeSavedOrderAmendment(body:AmendmentBody) {
  if(!body||typeof body!=='object'||!uuid.test(body.amendment_id??'')) throw new TypeError('amendment_id must be a UUID');
  if(!Number.isSafeInteger(body.expected_revision)||(body.expected_revision??0)<1) throw new TypeError('expected_revision must be a positive integer');
  if(typeof body.pin!=='string'||!/^\d{6,12}$/.test(body.pin)) throw new TypeError('a valid 6–12 digit manager or owner PIN is required');
  if(typeof body.reason!=='string'||body.reason.trim().length<1||body.reason.trim().length>500) throw new TypeError('reason must contain 1–500 characters');
  if(!Array.isArray(body.lines)||body.lines.length<1||body.lines.length>100) throw new TypeError('lines must contain 1–100 current order lines');
  const lines=body.lines.map(line=>{
    if(!line||typeof line.item_id!=='string'||!line.item_id||line.item_id.length>128||
      !Number.isSafeInteger(line.quantity)||(line.quantity??0)<1||(line.quantity??0)>999||
      (line.line_id!==undefined&&(typeof line.line_id!=='string'||!line.line_id||line.line_id.length>128))||
      (line.modifiers!==undefined&&(!Array.isArray(line.modifiers)||line.modifiers.length>30||line.modifiers.some(v=>typeof v!=='string'||!v)))||
      (line.notes!==undefined&&line.notes!==null&&typeof line.notes!=='string')) throw new TypeError('amendment line is invalid');
    const modifiers=[...(line.modifiers??[])].sort();
    if(new Set(modifiers).size!==modifiers.length) throw new TypeError('duplicate modifier option');
    return {line_id:line.line_id,item_id:line.item_id,quantity:line.quantity!,modifiers,notes:typeof line.notes==='string'?line.notes.slice(0,500):null};
  });
  if(new Set(lines.filter(x=>x.line_id).map(x=>x.line_id)).size!==lines.filter(x=>x.line_id).length) throw new TypeError('duplicate line_id');
  if(new Set(lines.map(x=>x.item_id)).size>98||new Set(lines.flatMap(x=>x.modifiers)).size>99) throw new TypeError('amendment exceeds catalog lookup limits');
  if(body.order_type!==undefined&&!['dine_in','takeaway','delivery'].includes(body.order_type)) throw new TypeError('order_type is invalid');
  return {amendment_id:body.amendment_id!.toLowerCase(),expected_revision:body.expected_revision!,
    pin:body.pin,reason:body.reason.trim(),order_type:body.order_type,
    dining_table_id:body.dining_table_id===undefined?undefined:typeof body.dining_table_id==='string'?body.dining_table_id:null,
    notes:body.notes===undefined?undefined:typeof body.notes==='string'?body.notes.slice(0,1000):null,lines};
}
function snapshot(line:{item_name:string;quantity:number;unit_price_minor:number;line_total_minor:number;notes:string|null;
  preparation_station:string;modifiers:Array<{name:string;price_delta_minor:number}>}) { return JSON.stringify(line); }
function canAmend(principal:AuthPrincipal){return ['owner','manager','cashier','waiter'].includes(principal.role);}


export async function applySavedOrderAmendment(
  c:Context<AuthEnv>,p:AuthPrincipal,body:ReturnType<typeof normalizeSavedOrderAmendment>,
  auth:Extract<Awaited<ReturnType<typeof reauthorizeSavedOrderAmendment>>,{authorized:true}>,
  proposalApproval?:{proposalId:string;proposalUuid:string;requesterUserId:string},
){
  const db=c.env.DB,orderId=c.req.param('orderId');
    const semantic={order_id:orderId,amendment_id:body.amendment_id,expected_revision:body.expected_revision,reason:body.reason,
      order_type:body.order_type,dining_table_id:body.dining_table_id,notes:body.notes,lines:body.lines};
    const payloadHash=await digest(JSON.stringify(semantic));
    const prior=await db.prepare(`SELECT outlet_id,operation_type,payload_hash,state,result_json FROM sync_operations
      WHERE business_id=? AND device_id=? AND operation_id=?`).bind(p.businessId,p.deviceId,body.amendment_id)
      .first<{outlet_id:string;operation_type:string;payload_hash:string;state:string;result_json:string|null}>();
    if(prior){
      if(prior.outlet_id!==p.outletId||prior.operation_type!=='saved_order_amendment'||prior.payload_hash!==payloadHash||prior.state!=='succeeded'||!prior.result_json)
        return fail(c,409,'amendment_id already exists with a different or incomplete payload');
      return c.json({...JSON.parse(prior.result_json),replayed:true});
    }

    const order=await db.prepare(`SELECT id,outlet_id,status,revision_number,order_type,dining_table_id,notes,
      currency,discount_minor,tax_mode,service_charge_minor FROM orders
      WHERE business_id=? AND outlet_id=? AND id=?`).bind(p.businessId,p.outletId,orderId)
      .first<{id:string;outlet_id:string;status:string;revision_number:number;order_type:string;dining_table_id:string|null;
        notes:string|null;currency:string;discount_minor:number;tax_mode:'inclusive'|'exclusive';service_charge_minor:number}>();
    if(!order)return fail(c,404,'order not found');
    if(order.status==='paid'||order.status==='voided'||!['submitted','open'].includes(order.status))
      return fail(c,409,'paid, voided or otherwise closed orders cannot be amended');
    if(order.revision_number!==body.expected_revision)return fail(c,409,'order revision is stale; refresh before correcting');
    const [payment,receipt]=await Promise.all([
      db.prepare(`SELECT id FROM payments WHERE business_id=? AND order_id=? AND status='recorded' LIMIT 1`).bind(p.businessId,orderId).first(),
      db.prepare(`SELECT id FROM receipt_issuances WHERE business_id=? AND outlet_id=? AND order_id=? LIMIT 1`).bind(p.businessId,p.outletId,orderId).first()
    ]);
    if(payment)return fail(c,409,'orders with recorded payments cannot be amended');
    if(receipt)return fail(c,409,'orders with an issued receipt cannot be amended');

    const currentResult=await db.prepare(`SELECT id,item_id,item_name_snapshot,sku_snapshot,quantity,unit_price_minor,
      tax_rate_bps,line_total_minor,preparation_station,notes,tax_name_snapshot
      FROM order_lines WHERE business_id=? AND order_id=? AND cancelled_at IS NULL ORDER BY id`)
      .bind(p.businessId,orderId).all<ExistingLine>();
    const current=new Map((currentResult.results??[]).map(x=>[x.id,x]));
    for(const line of body.lines) if(line.line_id&&(!current.has(line.line_id)||current.get(line.line_id)!.item_id!==line.item_id))
      return fail(c,422,'line_id must identify an active line for this order and item; replace an item by removing and adding');
    if(body.lines.some(x=>x.line_id===undefined)&&body.lines.length+current.size>100)
      return fail(c,422,'amended order exceeds 100 lines');
    const outlet=await db.prepare(`SELECT o.currency,o.tax_mode,o.default_tax_rate_bps,o.tax_name,o.service_charge_bps,
      o.service_charge_taxable,b.country_code,b.market_pack_version,o.tax_registration_number
      FROM outlets o JOIN businesses b ON b.id=o.business_id
      WHERE o.business_id=? AND o.id=? AND o.status='active' AND b.status='active'`)
      .bind(p.businessId,p.outletId).first<{currency:string;tax_mode:'inclusive'|'exclusive';default_tax_rate_bps:number;
        tax_name:string;service_charge_bps:number;service_charge_taxable:number;country_code:string;
        market_pack_version:string;tax_registration_number:string|null}>();
    if(!outlet)return fail(c,403,'outlet unavailable');
    const tableId=body.dining_table_id===undefined?order.dining_table_id:body.dining_table_id;
    const orderType=body.order_type??order.order_type;
    const orderNotes=body.notes===undefined?order.notes:body.notes;
    if(orderType==='dine_in'&&!tableId)return fail(c,422,'dining_table_id is required for dine-in orders');
    if(orderType!=='dine_in'&&tableId)return fail(c,422,'dining_table_id is only valid for dine-in orders');
    if(tableId){const table=await db.prepare('SELECT id FROM dining_tables WHERE business_id=? AND outlet_id=? AND id=? AND active=1')
      .bind(p.businessId,p.outletId,tableId).first();if(!table)return fail(c,422,'dining table is not available at this outlet');}

    const itemIds=[...new Set(body.lines.map(x=>x.item_id))], ip=itemIds.map(()=>'?').join(',');
    const itemRows=await db.prepare(`SELECT i.id,i.name,i.sku,i.price_minor,i.tax_rate_bps,i.tax_name,i.tax_rate_override_bps,
      i.preparation_station,i.active,i.category_id FROM menu_items i JOIN menu_categories c
      ON c.business_id=i.business_id AND c.id=i.category_id
      WHERE i.business_id=? AND i.active=1 AND c.active=1 AND (c.outlet_id IS NULL OR c.outlet_id=?)
      AND i.id IN (${ip})`).bind(p.businessId,p.outletId,...itemIds).all<Item>();
    const items=new Map((itemRows.results??[]).map(x=>[x.id,x]));
    if(items.size!==itemIds.length)return fail(c,422,'one or more items are unavailable at this outlet');
    const optionIds=[...new Set(body.lines.flatMap(x=>x.modifiers))], modifiers=new Map<string,Modifier>();
    if(optionIds.length){
      const op=optionIds.map(()=>'?').join(',');
      const rows=await db.prepare(`SELECT o.id,o.group_id,o.name,o.price_delta_minor,g.min_select,g.max_select,g.required
        FROM modifier_options o JOIN modifier_groups g ON g.business_id=o.business_id AND g.id=o.group_id
        WHERE o.business_id=? AND o.active=1 AND o.id IN (${op})`).bind(p.businessId,...optionIds).all<Modifier>();
      for(const x of rows.results??[])modifiers.set(x.id,x);
      if(modifiers.size!==optionIds.length)return fail(c,422,'one or more modifiers are unavailable');
    }
    const prepared=[];
    for(const line of body.lines){
      const item=items.get(line.item_id)!; const selected=line.modifiers.map(id=>modifiers.get(id)!);
      const assoc=await db.prepare(`SELECT g.id,g.min_select,g.max_select,g.required FROM item_modifier_groups img
        JOIN modifier_groups g ON g.business_id=img.business_id AND g.id=img.modifier_group_id
        WHERE img.business_id=? AND img.item_id=?`).bind(p.businessId,item.id)
        .all<{id:string;min_select:number;max_select:number;required:number}>();
      const allowed=new Map((assoc.results??[]).map(x=>[x.id,x])), counts=new Map<string,number>();
      for(const opt of selected){if(!allowed.has(opt.group_id))return fail(c,422,'modifier is not available for selected item');
        counts.set(opt.group_id,(counts.get(opt.group_id)??0)+1);}
      for(const group of allowed.values()){const count=counts.get(group.id)??0;
        if(count<group.min_select||count>group.max_select||(group.required&&count===0))
          return fail(c,422,'modifier selection does not satisfy group requirements');}
      const rate=item.tax_rate_override_bps??(item.tax_rate_bps>0?item.tax_rate_bps:outlet.default_tax_rate_bps);
      const modifierUnit=selected.reduce((sum,x)=>sum+x.price_delta_minor,0);
      const lineGross=(item.price_minor+modifierUnit)*line.quantity;
      if(!Number.isSafeInteger(lineGross)||lineGross<0)return fail(c,422,'line total exceeds supported amount');
      prepared.push({...line,item,selected,rate,unitPrice:item.price_minor,modifierUnit,lineGross,
        taxName:item.tax_name==='Tax'?outlet.tax_name:item.tax_name});
    }
    let tax;
    try{tax=calculateOrderTax({lines:prepared.map(x=>({amountMinor:x.lineGross,rateBps:x.rate,taxName:x.taxName})),
      taxMode:outlet.tax_mode,serviceChargeBps:outlet.service_charge_bps,serviceChargeTaxable:outlet.service_charge_taxable===1,
      serviceChargeTaxRateBps:outlet.default_tax_rate_bps,serviceChargeTaxName:outlet.tax_name});}
    catch{return fail(c,422,'order totals exceed supported limits');}
    const total=tax.totalMinor-order.discount_minor;
    if(!Number.isSafeInteger(total)||total<0)return fail(c,422,'amended total is below the existing discount');
    const beforeSnapshot={order_type:order.order_type,dining_table_id:order.dining_table_id,notes:order.notes,
      lines:currentResult.results};
    const afterSnapshot={order_type:orderType,dining_table_id:tableId,notes:orderNotes,
      lines:prepared.map(x=>({line_id:x.line_id??null,item_id:x.item.id,item_name:x.item.name,quantity:x.quantity,
        modifiers:x.selected.map(o=>({id:o.id,name:o.name,price_delta_minor:o.price_delta_minor})),notes:x.notes,
        unit_price_minor:x.unitPrice,line_total_minor:x.lineGross}))};
    const pricingSnapshot={currency:outlet.currency,tax_mode:outlet.tax_mode,subtotal_minor:tax.subtotalMinor,
      service_charge_minor:tax.serviceChargeMinor,tax_minor:tax.taxMinor,total_minor:total,discount_minor:order.discount_minor,
      breakdown:tax.breakdown};
    const amendmentRowId=crypto.randomUUID(), now=new Date().toISOString(), resulting=order.revision_number+1;
    const statements=[];
    statements.push(db.prepare(`INSERT INTO sync_operations(id,business_id,outlet_id,device_id,operation_id,operation_type,payload_hash,state)
      VALUES (?,?,?,?,?,'saved_order_amendment',?,'processing')`).bind(crypto.randomUUID(),p.businessId,p.outletId,p.deviceId,body.amendment_id,payloadHash));
    statements.push(db.prepare(`INSERT INTO order_amendments
      (id,business_id,outlet_id,order_id,amendment_id,expected_revision,resulting_revision,actor_user_id,actor_role,
       actor_device_id,authorization_mode,authorization_at,reason,payload_hash,before_snapshot_json,after_snapshot_json,pricing_snapshot_json)
      VALUES (?,?,?,?,?,?,?,?,?,?,'online',?,?,?,?,?,?)`).bind(amendmentRowId,p.businessId,p.outletId,orderId,
        body.amendment_id,order.revision_number,resulting,auth.actorUserId,auth.actorRole,p.deviceId,auth.authorizedAt,
        body.reason,payloadHash,JSON.stringify(beforeSnapshot),JSON.stringify(afterSnapshot),JSON.stringify(pricingSnapshot)));

    const existingModifierRows=await db.prepare(`SELECT olm.order_line_id,olm.option_name_snapshot,olm.price_delta_minor
      FROM order_line_modifiers olm JOIN order_lines l ON l.business_id=olm.business_id AND l.id=olm.order_line_id
      WHERE l.business_id=? AND l.order_id=?`).bind(p.businessId,orderId)
      .all<{order_line_id:string;option_name_snapshot:string;price_delta_minor:number}>();
    const oldModifiers=new Map<string,Array<{name:string;price_delta_minor:number}>>();
    for(const m of existingModifierRows.results??[]){const a=oldModifiers.get(m.order_line_id)??[];
      a.push({name:m.option_name_snapshot,price_delta_minor:m.price_delta_minor});oldModifiers.set(m.order_line_id,a);}
    let eventIndex=0;
    const addEvent=(ticketId:string|null,lineId:string|null,kind:string,before:string|null,after:string|null)=>{
      statements.push(db.prepare(`INSERT INTO kitchen_amendment_events
        (id,business_id,outlet_id,order_id,amendment_row_id,event_index,ticket_id,order_line_id,event_kind,
         before_snapshot_json,after_snapshot_json,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
        .bind(crypto.randomUUID(),p.businessId,p.outletId,orderId,amendmentRowId,eventIndex++,ticketId,lineId,kind,before,after,now));
    };
    for(const old of currentResult.results??[]){
      if(body.lines.some(x=>x.line_id===old.id))continue;
      const ticket=await db.prepare('SELECT ticket_id FROM kitchen_ticket_lines WHERE business_id=? AND order_line_id=? ORDER BY ticket_id LIMIT 1')
        .bind(p.businessId,old.id).first<{ticket_id:string}>();
      if(!ticket)return fail(c,409,'original kitchen ticket line is missing; amendment blocked');
      const snap={item_name:old.item_name_snapshot,quantity:old.quantity,unit_price_minor:old.unit_price_minor,
        line_total_minor:old.line_total_minor,notes:old.notes,preparation_station:old.preparation_station,modifiers:oldModifiers.get(old.id)??[]};
      statements.push(db.prepare('UPDATE order_lines SET cancelled_at=? WHERE business_id=? AND id=? AND cancelled_at IS NULL')
        .bind(now,p.businessId,old.id));
      addEvent(ticket.ticket_id,old.id,'line_removed',snapshot(snap),null);
    }
    for(const line of prepared){
      const old=line.line_id?current.get(line.line_id):undefined;
      const lineId=old?.id??crypto.randomUUID();
      const after={item_name:line.item.name,quantity:line.quantity,unit_price_minor:line.unitPrice,
        line_total_minor:line.lineGross,notes:line.notes,preparation_station:line.item.preparation_station,
        modifiers:line.selected.map(o=>({name:o.name,price_delta_minor:o.price_delta_minor}))};
      if(old){
        const before={item_name:old.item_name_snapshot,quantity:old.quantity,unit_price_minor:old.unit_price_minor,
          line_total_minor:old.line_total_minor,notes:old.notes,preparation_station:old.preparation_station,modifiers:oldModifiers.get(old.id)??[]};
        const qtyChanged=old.quantity!==line.quantity, notesChanged=old.notes!==line.notes;
        const modsChanged=JSON.stringify(before.modifiers)!==JSON.stringify(after.modifiers);
        if(qtyChanged||notesChanged||modsChanged){
          statements.push(db.prepare(`UPDATE order_lines SET quantity=?,unit_price_minor=?,tax_rate_bps=?,line_total_minor=?,
            notes=?,tax_name_snapshot=? WHERE business_id=? AND id=? AND cancelled_at IS NULL`)
            .bind(line.quantity,line.unitPrice,line.rate,line.lineGross,line.notes,line.taxName,p.businessId,lineId));
          statements.push(db.prepare('DELETE FROM order_line_modifiers WHERE business_id=? AND order_line_id=?').bind(p.businessId,lineId));
          for(const option of line.selected)statements.push(db.prepare(`INSERT INTO order_line_modifiers
            (id,business_id,order_line_id,option_id,option_name_snapshot,price_delta_minor) VALUES (?,?,?,?,?,?)`)
            .bind(crypto.randomUUID(),p.businessId,lineId,option.id,option.name,option.price_delta_minor));
          const ticket=await db.prepare('SELECT ticket_id FROM kitchen_ticket_lines WHERE business_id=? AND order_line_id=? ORDER BY ticket_id LIMIT 1')
            .bind(p.businessId,lineId).first<{ticket_id:string}>();
          if(!ticket)return fail(c,409,'original kitchen ticket line is missing; amendment blocked');
          if(qtyChanged)addEvent(ticket.ticket_id,lineId,'quantity_changed',snapshot(before),snapshot(after));
          if(modsChanged)addEvent(ticket.ticket_id,lineId,'modifiers_changed',snapshot(before),snapshot(after));
          if(notesChanged)addEvent(ticket.ticket_id,lineId,'line_note_changed',snapshot(before),snapshot(after));
        }
      }else{
        statements.push(db.prepare(`INSERT INTO order_lines
          (id,business_id,order_id,item_id,item_name_snapshot,sku_snapshot,quantity,unit_price_minor,tax_rate_bps,
           line_total_minor,preparation_station,notes,tax_name_snapshot)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).bind(lineId,p.businessId,orderId,line.item.id,line.item.name,line.item.sku,
            line.quantity,line.unitPrice,line.rate,line.lineGross,line.item.preparation_station,line.notes,line.taxName));
        for(const option of line.selected)statements.push(db.prepare(`INSERT INTO order_line_modifiers
          (id,business_id,order_line_id,option_id,option_name_snapshot,price_delta_minor) VALUES (?,?,?,?,?,?)`)
          .bind(crypto.randomUUID(),p.businessId,lineId,option.id,option.name,option.price_delta_minor));
        const ticketId=crypto.randomUUID();
        statements.push(db.prepare(`INSERT INTO kitchen_tickets(id,business_id,outlet_id,order_id,station,status)
          VALUES (?,?,?,?,?,'queued')`).bind(ticketId,p.businessId,p.outletId,orderId,line.item.preparation_station));
        statements.push(db.prepare(`INSERT INTO kitchen_ticket_lines
          (business_id,ticket_id,order_line_id,quantity,item_name_snapshot,notes_snapshot,preparation_station_snapshot,modifiers_snapshot_json)
          VALUES (?,?,?,?,?,?,?,?)`).bind(p.businessId,ticketId,lineId,line.quantity,line.item.name,line.notes,
            line.item.preparation_station,JSON.stringify(after.modifiers)));
        addEvent(ticketId,lineId,'line_added',null,snapshot(after));
      }
    }
    const orderDetailsChanged=order.order_type!==orderType||order.dining_table_id!==tableId||order.notes!==orderNotes;
    if(orderDetailsChanged)addEvent(null,null,'order_details_changed',
      JSON.stringify({order_type:order.order_type,dining_table_id:order.dining_table_id,notes:order.notes}),
      JSON.stringify({order_type:orderType,dining_table_id:tableId,notes:orderNotes}));
    statements.push(db.prepare(`DELETE FROM order_taxes WHERE business_id=? AND order_id=?`).bind(p.businessId,orderId));
    for(const row of tax.breakdown)statements.push(db.prepare(`INSERT INTO order_taxes
      (business_id,order_id,tax_name_snapshot,rate_bps,taxable_net_minor,tax_minor) VALUES (?,?,?,?,?,?)`)
      .bind(p.businessId,orderId,row.taxName,row.rateBps,row.taxableNetMinor,row.taxMinor));
    const revisionStatementIndex=statements.length;
    statements.push(db.prepare(`UPDATE orders SET order_type=?,dining_table_id=?,notes=?,currency=?,subtotal_minor=?,
      tax_minor=?,total_minor=?,tax_mode=?,service_charge_minor=?,market_country_code_snapshot=?,
      market_pack_version_snapshot=?,tax_registration_number_snapshot=?,revision_number=?,updated_at=?
      WHERE business_id=? AND outlet_id=? AND id=? AND revision_number=? AND status IN ('open','submitted')
      AND NOT EXISTS (SELECT 1 FROM payments WHERE business_id=? AND order_id=? AND status='recorded')
      AND NOT EXISTS (SELECT 1 FROM receipt_issuances WHERE business_id=? AND order_id=?)`)
      .bind(orderType,tableId,orderNotes,outlet.currency,tax.subtotalMinor,tax.taxMinor,total,outlet.tax_mode,tax.serviceChargeMinor,
        outlet.country_code,outlet.market_pack_version,outlet.tax_registration_number,resulting,now,p.businessId,p.outletId,orderId,
        body.expected_revision,p.businessId,orderId,p.businessId,orderId));
    if(proposalApproval){
      statements.push(db.prepare(`INSERT INTO audit_events
        (id,business_id,outlet_id,actor_user_id,event_type,entity_type,entity_id,metadata_json)
        VALUES (?,?,?,?,?,?,?,?)`).bind(crypto.randomUUID(),p.businessId,p.outletId,
          auth.actorUserId,'order.amendment.proposal.approved','order_amendment_proposal',
          proposalApproval.proposalId,JSON.stringify({order_id:orderId,requester_user_id:proposalApproval.requesterUserId,approver_user_id:auth.actorUserId,
            approver_role:auth.actorRole,proposal_uuid:proposalApproval.proposalUuid,revision:resulting})));
    }
    statements.push(db.prepare(`INSERT INTO audit_events
      (id,business_id,outlet_id,actor_user_id,event_type,entity_type,entity_id,metadata_json)
      VALUES (?,?,?,?,?,?,?,?)`).bind(crypto.randomUUID(),p.businessId,p.outletId,auth.actorUserId,
        'order.amended','order',orderId,JSON.stringify({amendment_id:body.amendment_id,revision:resulting,
          actor_role:auth.actorRole,device_id:p.deviceId,reason:body.reason})));
    const result={order_id:orderId,amendment_id:body.amendment_id,revision:resulting,status:'accepted',
      subtotal_minor:tax.subtotalMinor,tax_minor:tax.taxMinor,total_minor:total,accepted_at:now};
    let proposalStatementIndex=-1;
    if(proposalApproval){
      proposalStatementIndex=statements.length;
      statements.push(db.prepare(`UPDATE order_amendment_proposals
        SET state='accepted',updated_at=?,terminal_reason=NULL,decided_by_user_id=?,decided_by_device_id=?,decision_at=?,decision_result_json=?
        WHERE business_id=? AND outlet_id=? AND order_id=? AND id=? AND state='awaiting_manager'
          AND expires_at>? AND expected_revision=?`)
        .bind(now,auth.actorUserId,p.deviceId,now,JSON.stringify(result),p.businessId,p.outletId,orderId,
          proposalApproval.proposalId,now,body.expected_revision));
    }
    statements.push(db.prepare(`UPDATE sync_operations SET state='succeeded',result_json=?,completed_at=?
      WHERE business_id=? AND device_id=? AND operation_id=? AND state='processing'`)
      .bind(JSON.stringify(result),now,p.businessId,p.deviceId,body.amendment_id));
    try{
      const batch=await db.batch(statements);
      const revisionUpdate=batch[revisionStatementIndex];
      if(proposalApproval){
        const proposalUpdate=batch[proposalStatementIndex];
        if(Number(proposalUpdate?.meta?.changes??0)!==1)return fail(c,409,'proposal was already decided, expired or changed; refresh before retrying');
      }
      if(Number(revisionUpdate?.meta?.changes??0)!==1)return fail(c,409,'order changed concurrently; refresh and retry');
      return c.json({...result,replayed:false},201);
    }catch{
      const winner=await db.prepare(`SELECT outlet_id,operation_type,payload_hash,state,result_json FROM sync_operations
        WHERE business_id=? AND device_id=? AND operation_id=?`).bind(p.businessId,p.deviceId,body.amendment_id)
        .first<{outlet_id:string;operation_type:string;payload_hash:string;state:string;result_json:string|null}>();
      if(winner?.outlet_id===p.outletId&&winner.operation_type==='saved_order_amendment'&&winner.payload_hash===payloadHash&&winner.state==='succeeded'&&winner.result_json)
        return c.json({...JSON.parse(winner.result_json),replayed:true});
      return fail(c,409,'amendment conflicted; refresh the order and retry with a new amendment_id');
    }
}

export function registerOrderAmendmentRoutes(app:Hono<AuthEnv>) {
  const guard=async(c:Context<AuthEnv>,next:()=>Promise<void>)=>{
    const p=await authenticate(c); if(!p)return fail(c,401,'unauthorized');
    if(!canAmend(p))return fail(c,403,'forbidden'); c.set('principal',p); return next();
  };
  app.use('/orders/*/amendments',guard);
  app.use('/orders/*/amendments/*',guard);

  // Saved-order read model used by the waiter correction screen. It excludes
  // settled/receipted orders and returns only the active order-line projection.
  app.get('/orders',async c=>{
    const p=c.get('principal'),db=c.env.DB;
    const rows=await db.prepare(`SELECT o.id,o.order_number,o.order_type,o.dining_table_id,o.notes,
      o.status,o.revision_number,o.total_minor,o.currency,o.created_at
      FROM orders o
      WHERE o.business_id=? AND o.outlet_id=? AND o.status IN ('open','submitted')
        AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.business_id=o.business_id AND p.order_id=o.id AND p.status='recorded')
        AND NOT EXISTS (SELECT 1 FROM receipt_issuances r WHERE r.business_id=o.business_id AND r.outlet_id=o.outlet_id AND r.order_id=o.id)
      ORDER BY o.created_at DESC,o.id DESC LIMIT 50`).bind(p.businessId,p.outletId)
      .all<{id:string;order_number:string;order_type:string;dining_table_id:string|null;notes:string|null;
        status:string;revision_number:number;total_minor:number;currency:string;created_at:string}>();
    const orders=rows.results??[];
    if(!orders.length)return c.json({orders:[]});
    const ids=orders.map(x=>x.id),marks=ids.map(()=>'?').join(',');
    const lines=await db.prepare(`SELECT id,order_id,item_id,item_name_snapshot,quantity,unit_price_minor,
      line_total_minor,notes FROM order_lines WHERE business_id=? AND order_id IN (${marks})
      AND cancelled_at IS NULL ORDER BY order_id,id`).bind(p.businessId,...ids)
      .all<{id:string;order_id:string;item_id:string;item_name_snapshot:string;quantity:number;
        unit_price_minor:number;line_total_minor:number;notes:string|null}>();
    const lineRows=lines.results??[],lineIds=lineRows.map(x=>x.id),byLine=new Map<string,string[]>();
    if(lineIds.length){
      const mods=await db.prepare(`SELECT olm.order_line_id,olm.option_id FROM order_line_modifiers olm
        WHERE olm.business_id=? AND olm.order_line_id IN (
          SELECT l.id FROM order_lines l
          WHERE l.business_id=? AND l.order_id IN (
            SELECT o.id FROM orders o WHERE o.business_id=? AND o.outlet_id=?
              AND o.status IN ('open','submitted')
              AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.business_id=o.business_id AND p.order_id=o.id AND p.status='recorded')
              AND NOT EXISTS (SELECT 1 FROM receipt_issuances r WHERE r.business_id=o.business_id AND r.outlet_id=o.outlet_id AND r.order_id=o.id)
            ORDER BY o.created_at DESC,o.id DESC LIMIT 50
          )
        ) ORDER BY olm.order_line_id,olm.id`)
        .bind(p.businessId,p.businessId,p.businessId,p.outletId).all<{order_line_id:string;option_id:string}>();
      for(const m of mods.results??[]){const a=byLine.get(m.order_line_id)??[];a.push(m.option_id);byLine.set(m.order_line_id,a);}
    }
    return c.json({orders:orders.map(order=>({...order,lines:lineRows.filter(line=>line.order_id===order.id)
      .map(line=>({...line,modifiers:byLine.get(line.id)??[]}))}))});
  });

  app.post('/orders/:orderId/amendments',async c=>{
    let body:ReturnType<typeof normalizeSavedOrderAmendment>;
    try{body=normalizeSavedOrderAmendment(await c.req.json<AmendmentBody>());}catch(e){return fail(c,400,e instanceof Error?e.message:'invalid amendment');}
    const p=c.get('principal'),db=c.env.DB,orderId=c.req.param('orderId');
    if(!orderId||orderId.length>128)return fail(c,400,'order id is invalid');
    if(!p.deviceId)return fail(c,403,'registered device session required');
    const auth=await reauthorizeSavedOrderAmendment(db,p,body.pin);
    if(!auth.authorized)return fail(c,auth.reason==='device_required'?403:auth.reason==='locked'?429:403,
      auth.reason==='locked'?'manager PIN is temporarily locked':'current owner or manager PIN verification failed');

    return applySavedOrderAmendment(c,p,body,auth);
  });
}
