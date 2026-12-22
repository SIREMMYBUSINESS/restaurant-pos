import { Hono, type Context } from 'hono';
import { authenticate, type AuthEnv, type AuthPrincipal } from './auth';
import { reauthorizeManagerApproval } from './order-amendment-auth';
import { applySavedOrderAmendment, normalizeSavedOrderAmendment, type AmendmentBody } from './order-amendments';

type ProposalLine = {
  line_id?: string;
  item_id?: string;
  quantity?: number;
  modifiers?: string[];
  notes?: string | null;
};
type ProposalBody = {
  proposal_uuid?: string;
  expected_revision?: number;
  reason?: string;
  order_type?: 'dine_in' | 'takeaway' | 'delivery';
  dining_table_id?: string | null;
  notes?: string | null;
  lines?: ProposalLine[];
};
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const encoder = new TextEncoder();
const TTL_MS = 10 * 60 * 1000;

async function sha256(value: string): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value)));
  return [...bytes].map(v => v.toString(16).padStart(2, '0')).join('');
}
function fail(c: Context<AuthEnv>, status: 400 | 401 | 403 | 404 | 409 | 410 | 422 | 429, error: string) {
  return c.json({ error }, status);
}
function normalize(body: ProposalBody) {
  if (!body || typeof body !== 'object' || !uuid.test(body.proposal_uuid ?? ''))
    throw new TypeError('proposal_uuid must be a UUID');
  if (Object.prototype.hasOwnProperty.call(body, 'pin'))
    throw new TypeError('manager PIN is not accepted when creating a proposal');
  if (!Number.isSafeInteger(body.expected_revision) || (body.expected_revision ?? 0) < 1)
    throw new TypeError('expected_revision must be a positive integer');
  if (typeof body.reason !== 'string' || body.reason.trim().length < 1 || body.reason.trim().length > 500)
    throw new TypeError('reason must contain 1–500 characters');
  if (!Array.isArray(body.lines) || body.lines.length < 1 || body.lines.length > 100)
    throw new TypeError('lines must contain 1–100 active order lines');
  const lines = body.lines.map(line => {
    if (!line || typeof line.item_id !== 'string' || !line.item_id || line.item_id.length > 128 ||
      !Number.isSafeInteger(line.quantity) || (line.quantity ?? 0) < 1 || (line.quantity ?? 0) > 999 ||
      (line.line_id !== undefined && (typeof line.line_id !== 'string' || !line.line_id || line.line_id.length > 128)) ||
      (line.modifiers !== undefined && (!Array.isArray(line.modifiers) || line.modifiers.length > 30 ||
        line.modifiers.some(v => typeof v !== 'string' || !v || v.length > 128))) ||
      (line.notes !== undefined && line.notes !== null && typeof line.notes !== 'string'))
      throw new TypeError('proposal line is invalid');
    const modifiers = [...(line.modifiers ?? [])].sort();
    if (new Set(modifiers).size !== modifiers.length) throw new TypeError('duplicate modifier option');
    return {
      line_id: line.line_id,
      item_id: line.item_id,
      quantity: line.quantity!,
      modifiers,
      notes: typeof line.notes === 'string' ? line.notes.slice(0, 500) : null,
    };
  });
  const existingIds = lines.filter(x => x.line_id).map(x => x.line_id!);
  if (new Set(existingIds).size !== existingIds.length) throw new TypeError('duplicate line_id');
  if (new Set(lines.map(x => x.item_id)).size > 98 || new Set(lines.flatMap(x => x.modifiers)).size > 99)
    throw new TypeError('proposal exceeds catalog lookup limits');
  if (body.order_type !== undefined && !['dine_in', 'takeaway', 'delivery'].includes(body.order_type))
    throw new TypeError('order_type is invalid');
  if (body.dining_table_id !== undefined && body.dining_table_id !== null &&
      (typeof body.dining_table_id !== 'string' || body.dining_table_id.length > 128))
    throw new TypeError('dining_table_id is invalid');
  if (body.notes !== undefined && body.notes !== null && typeof body.notes !== 'string')
    throw new TypeError('order notes are invalid');
  return {
    proposal_uuid: body.proposal_uuid!.toLowerCase(),
    expected_revision: body.expected_revision!,
    reason: body.reason.trim(),
    order_type: body.order_type,
    dining_table_id: body.dining_table_id,
    notes: typeof body.notes === 'string' ? body.notes.slice(0, 1000) : body.notes,
    lines,
  };
}
function canRequest(p: AuthPrincipal) { return p.role === 'waiter' || p.role === 'cashier'; }
function canAccessProposalRoutes(p: AuthPrincipal) {
  return ['owner','manager','waiter','cashier'].includes(p.role);
}

export function registerOrderAmendmentProposalRoutes(app: Hono<AuthEnv>) {
  const guard = async (c: Context<AuthEnv>, next: () => Promise<void>) => {
    const principal = await authenticate(c);
    if (!principal) return fail(c, 401, 'unauthorized');
    if (!canAccessProposalRoutes(principal) || !principal.deviceId) return fail(c, 403, 'paired POS session required');
    c.set('principal', principal);
    return next();
  };
  app.use('/orders/*/amendment-proposals', guard);
  app.use('/orders/*/amendment-proposals/*', guard);
  app.use('/amendment-proposals', guard);
  app.use('/amendment-proposals/*', guard);


  // A manager proves their identity with a fresh PIN on the requester's
  // authenticated terminal. No manager session or replacement token is issued.
  app.post('/amendment-proposals/manager-queue', async c => {
    const p=c.get('principal'),db=c.env.DB;
    let body:{manager_user_id?:string;pin?:string};
    try{body=await c.req.json<{manager_user_id?:string;pin?:string}>();}catch{return fail(c,400,'manager identity and PIN are required');}
    if(typeof body.manager_user_id!=='string'||typeof body.pin!=='string'||!/^\d{6,12}$/.test(body.pin))
      return fail(c,400,'manager identity and a valid 6–12 digit PIN are required');
    const auth=await reauthorizeManagerApproval(db,p,body.manager_user_id,body.pin);
    if(!auth.authorized)return fail(c,auth.reason==='locked'?429:403,
      auth.reason==='locked'?'manager PIN is temporarily locked':'current owner or manager PIN verification failed');
    const now=new Date().toISOString();
    await db.prepare(`UPDATE order_amendment_proposals SET state='expired',updated_at=?,terminal_reason='expired'
      WHERE business_id=? AND outlet_id=? AND state='awaiting_manager' AND expires_at<=?`)
      .bind(now,p.businessId,p.outletId,now).run();
    await db.prepare(`UPDATE order_amendment_proposals SET state='stale',updated_at=?,terminal_reason='order_changed'
      WHERE business_id=? AND outlet_id=? AND state='awaiting_manager' AND EXISTS (
        SELECT 1 FROM orders o WHERE o.business_id=order_amendment_proposals.business_id
          AND o.outlet_id=order_amendment_proposals.outlet_id AND o.id=order_amendment_proposals.order_id
          AND (o.status NOT IN ('open','submitted') OR o.revision_number<>order_amendment_proposals.expected_revision
            OR EXISTS (SELECT 1 FROM payments pay WHERE pay.business_id=o.business_id AND pay.order_id=o.id AND pay.status='recorded')
            OR EXISTS (SELECT 1 FROM receipt_issuances receipt WHERE receipt.business_id=o.business_id
              AND receipt.outlet_id=o.outlet_id AND receipt.order_id=o.id))
      )`)
      .bind(now,p.businessId,p.outletId).run();
    const rows=await db.prepare(`SELECT p.id,p.proposal_uuid,p.order_id,p.expected_revision,p.canonical_payload_json,
      p.created_at,p.expires_at,p.requester_user_id,u.display_name AS requester_name,
      o.order_number,o.revision_number,o.order_type,o.dining_table_id,o.notes,o.total_minor,o.currency
      FROM order_amendment_proposals p
      JOIN staff_users u ON u.business_id=p.business_id AND u.id=p.requester_user_id
      JOIN orders o ON o.business_id=p.business_id AND o.id=p.order_id AND o.outlet_id=p.outlet_id
      WHERE p.business_id=? AND p.outlet_id=? AND p.state='awaiting_manager' AND p.expires_at>?
      ORDER BY p.created_at ASC,p.id ASC LIMIT 50`)
      .bind(p.businessId,p.outletId,now).all<{
        id:string;proposal_uuid:string;order_id:string;expected_revision:number;canonical_payload_json:string;
        created_at:string;expires_at:string;requester_user_id:string;requester_name:string;
        order_number:string;revision_number:number;order_type:string;dining_table_id:string|null;
        notes:string|null;total_minor:number;currency:string;
      }>();
    return c.json({proposals:(rows.results??[]).map(row=>({
      proposal_id:row.id,proposal_uuid:row.proposal_uuid,order_id:row.order_id,
      expected_revision:row.expected_revision,proposal:JSON.parse(row.canonical_payload_json),
      created_at:row.created_at,expires_at:row.expires_at,
      requester:{user_id:row.requester_user_id,display_name:row.requester_name},
      order:{order_number:row.order_number,revision_number:row.revision_number,order_type:row.order_type,
        dining_table_id:row.dining_table_id,notes:row.notes,total_minor:row.total_minor,currency:row.currency},
    }))});
  });

  app.post('/orders/:orderId/amendment-proposals', async c => {
    let body: ReturnType<typeof normalize>;
    try { body = normalize(await c.req.json<ProposalBody>()); }
    catch (error) { return fail(c, 400, error instanceof Error ? error.message : 'invalid proposal'); }
    const p = c.get('principal'), db = c.env.DB, orderId = c.req.param('orderId');
    if (!canRequest(p)) return fail(c,403,'only a waiter or cashier can submit an amendment proposal');
    if (!orderId || orderId.length > 128) return fail(c, 400, 'order id is invalid');
    const payload = {
      order_id: orderId,
      expected_revision: body.expected_revision,
      reason: body.reason,
      order_type: body.order_type,
      dining_table_id: body.dining_table_id,
      notes: body.notes,
      lines: body.lines,
    };
    const canonical = JSON.stringify(payload);
    const payloadHash = await sha256(canonical);
    const prior = await db.prepare(`SELECT id,outlet_id,order_id,payload_hash,state,created_at,expires_at,expected_revision
      FROM order_amendment_proposals
      WHERE business_id=? AND requester_device_id=? AND proposal_uuid=?`)
      .bind(p.businessId, p.deviceId, body.proposal_uuid)
      .first<{id:string;outlet_id:string;order_id:string;payload_hash:string;state:string;created_at:string;expires_at:string;expected_revision:number}>();
    if (prior) {
      if (prior.outlet_id !== p.outletId || prior.order_id !== orderId || prior.payload_hash !== payloadHash)
        return fail(c, 409, 'proposal UUID was already used with a different payload');
      if (prior.state === 'awaiting_manager' && prior.expires_at <= new Date().toISOString()) {
        await db.prepare(`UPDATE order_amendment_proposals SET state='expired',updated_at=?,terminal_reason='expired'
          WHERE business_id=? AND id=? AND state='awaiting_manager'`)
          .bind(new Date().toISOString(), p.businessId, prior.id).run();
        prior.state = 'expired';
      }
      return c.json({
        proposal_id: prior.id, proposal_uuid: body.proposal_uuid, order_id: orderId,
        expected_revision: prior.expected_revision, state: prior.state,
        created_at: prior.created_at, expires_at: prior.expires_at, replayed: true,
      });
    }

    const now = new Date();
    const nowIso = now.toISOString();
    const expiry = new Date(now.getTime() + TTL_MS).toISOString();
    const order = await db.prepare(`SELECT id,status,revision_number FROM orders
      WHERE business_id=? AND outlet_id=? AND id=?`)
      .bind(p.businessId, p.outletId, orderId)
      .first<{id:string;status:string;revision_number:number}>();
    if (!order) return fail(c, 404, 'order not found');
    if (!['open','submitted'].includes(order.status)) return fail(c, 409, 'order is not eligible for amendment');
    if (order.revision_number !== body.expected_revision) return fail(c, 409, 'order revision is stale; refresh before proposing');
    const [payment, receipt] = await Promise.all([
      db.prepare(`SELECT id FROM payments WHERE business_id=? AND order_id=? AND status='recorded' LIMIT 1`)
        .bind(p.businessId, orderId).first(),
      db.prepare(`SELECT id FROM receipt_issuances WHERE business_id=? AND outlet_id=? AND order_id=? LIMIT 1`)
        .bind(p.businessId, p.outletId, orderId).first(),
    ]);
    if (payment) return fail(c, 409, 'orders with recorded payments cannot be amended');
    if (receipt) return fail(c, 409, 'orders with an issued receipt cannot be amended');

    const current = await db.prepare(`SELECT id,item_id FROM order_lines
      WHERE business_id=? AND order_id=? AND cancelled_at IS NULL`)
      .bind(p.businessId, orderId).all<{id:string;item_id:string}>();
    const currentById = new Map((current.results ?? []).map(line => [line.id, line.item_id]));
    for (const line of body.lines) {
      if (line.line_id && currentById.get(line.line_id) !== line.item_id)
        return fail(c, 422, 'line_id must identify an active line for this order and item');
    }

    // Expiry is enforced on every create/read/cancel path; no cleanup job is required.
    await db.prepare(`UPDATE order_amendment_proposals SET state='expired',updated_at=?,terminal_reason='expired'
      WHERE business_id=? AND order_id=? AND state='awaiting_manager' AND expires_at<=?`)
      .bind(nowIso, p.businessId, orderId, nowIso).run();
    const proposalId = crypto.randomUUID();
    try {
      await db.prepare(`INSERT INTO order_amendment_proposals
        (id,business_id,outlet_id,order_id,proposal_uuid,requester_user_id,requester_device_id,
         expected_revision,canonical_payload_json,payload_hash,state,created_at,updated_at,expires_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,'awaiting_manager',?,?,?)`)
        .bind(proposalId,p.businessId,p.outletId,orderId,body.proposal_uuid,p.staffUserId,p.deviceId,
          body.expected_revision,canonical,payloadHash,nowIso,nowIso,expiry).run();
    } catch {
      const replay = await db.prepare(`SELECT id,outlet_id,order_id,payload_hash,state,created_at,expires_at,expected_revision
        FROM order_amendment_proposals
        WHERE business_id=? AND requester_device_id=? AND proposal_uuid=?`)
        .bind(p.businessId,p.deviceId,body.proposal_uuid)
        .first<{id:string;outlet_id:string;order_id:string;payload_hash:string;state:string;created_at:string;expires_at:string;expected_revision:number}>();
      if (replay) {
        if (replay.outlet_id !== p.outletId || replay.order_id !== orderId || replay.payload_hash !== payloadHash)
          return fail(c,409,'proposal UUID was already used with a different payload');
        return c.json({proposal_id:replay.id,proposal_uuid:body.proposal_uuid,order_id:orderId,
          expected_revision:replay.expected_revision,state:replay.state,created_at:replay.created_at,
          expires_at:replay.expires_at,replayed:true});
      }
      const conflict = await db.prepare(`SELECT id FROM order_amendment_proposals
        WHERE business_id=? AND order_id=? AND state='awaiting_manager'`)
        .bind(p.businessId,orderId).first<{id:string}>();
      if (conflict) return fail(c,409,'another manager-approval proposal is already pending for this order');
      return fail(c,409,'proposal could not be created; retry with the same proposal UUID and payload');
    }
    return c.json({
      proposal_id: proposalId, proposal_uuid: body.proposal_uuid, order_id: orderId,
      expected_revision: body.expected_revision, state: 'awaiting_manager',
      created_at: nowIso, expires_at: expiry, replayed: false,
    },201);
  });

  app.get('/orders/:orderId/amendment-proposals/:proposalId', async c => {
    const p = c.get('principal'), db = c.env.DB, orderId = c.req.param('orderId'), proposalId = c.req.param('proposalId');
    const row = await db.prepare(`SELECT id,proposal_uuid,order_id,expected_revision,canonical_payload_json,
      state,created_at,updated_at,expires_at,terminal_reason,requester_user_id,requester_device_id
      FROM order_amendment_proposals
      WHERE business_id=? AND outlet_id=? AND order_id=? AND id=? AND requester_user_id=? AND requester_device_id=?`)
      .bind(p.businessId,p.outletId,orderId,proposalId,p.staffUserId,p.deviceId)
      .first<{id:string;proposal_uuid:string;order_id:string;expected_revision:number;canonical_payload_json:string;state:string;
        created_at:string;updated_at:string;expires_at:string;terminal_reason:string|null;requester_user_id:string;requester_device_id:string}>();
    if (!row) return fail(c,404,'proposal not found');
    if (row.state === 'awaiting_manager' && row.expires_at <= new Date().toISOString()) {
      await db.prepare(`UPDATE order_amendment_proposals SET state='expired',updated_at=?,terminal_reason='expired'
        WHERE business_id=? AND id=? AND state='awaiting_manager'`)
        .bind(new Date().toISOString(),p.businessId,row.id).run();
      row.state = 'expired';
      row.terminal_reason = 'expired';
    }
    return c.json({
      proposal_id:row.id,proposal_uuid:row.proposal_uuid,order_id:row.order_id,
      expected_revision:row.expected_revision,state:row.state,proposal:JSON.parse(row.canonical_payload_json),
      created_at:row.created_at,updated_at:row.updated_at,expires_at:row.expires_at,
      terminal_reason:row.terminal_reason,
    });
  });

  app.post('/orders/:orderId/amendment-proposals/:proposalId/cancel', async c => {
    const p = c.get('principal'), db = c.env.DB, orderId = c.req.param('orderId'), proposalId = c.req.param('proposalId');
    const row = await db.prepare(`SELECT id,state,expires_at FROM order_amendment_proposals
      WHERE business_id=? AND outlet_id=? AND order_id=? AND id=? AND requester_user_id=? AND requester_device_id=?`)
      .bind(p.businessId,p.outletId,orderId,proposalId,p.staffUserId,p.deviceId)
      .first<{id:string;state:string;expires_at:string}>();
    if (!row) return fail(c,404,'proposal not found');
    const now = new Date().toISOString();
    if (row.state === 'awaiting_manager' && row.expires_at <= now) {
      await db.prepare(`UPDATE order_amendment_proposals SET state='expired',updated_at=?,terminal_reason='expired'
        WHERE business_id=? AND id=? AND state='awaiting_manager'`).bind(now,p.businessId,row.id).run();
      return c.json({proposal_id:row.id,state:'expired'});
    }
    if (row.state !== 'awaiting_manager') return c.json({proposal_id:row.id,state:row.state,replayed:true});
    await db.prepare(`UPDATE order_amendment_proposals SET state='cancelled',updated_at=?,terminal_reason='requester_cancelled'
      WHERE business_id=? AND id=? AND state='awaiting_manager' AND expires_at>?`)
      .bind(now,p.businessId,row.id,now).run();
    const updated = await db.prepare('SELECT state FROM order_amendment_proposals WHERE business_id=? AND id=?')
      .bind(p.businessId,row.id).first<{state:string}>();
    return c.json({proposal_id:row.id,state:updated?.state ?? 'unknown'});
  });
  // The manager identity and fresh PIN are verified against current staff records
  // while the waiter's bearer session remains active. The shared amendment executor
  // adds the decision to the same D1 batch as the order, ledger, audit, and KDS events.
  app.post('/orders/:orderId/amendment-proposals/:proposalId/approve', async c => {
    const p=c.get('principal'),db=c.env.DB,orderId=c.req.param('orderId'),proposalId=c.req.param('proposalId');
    let body:{manager_user_id?:string;pin?:string};
    try{body=await c.req.json<{manager_user_id?:string;pin?:string}>();}catch{return fail(c,400,'manager identity and PIN are required');}
    if(typeof body.manager_user_id!=='string'||typeof body.pin!=='string'||!/^\d{6,12}$/.test(body.pin))
      return fail(c,400,'manager identity and a valid 6–12 digit PIN are required');
    const auth=await reauthorizeManagerApproval(db,p,body.manager_user_id,body.pin);
    if(!auth.authorized)return fail(c,auth.reason==='locked'?429:403,
      auth.reason==='locked'?'manager PIN is temporarily locked':'current owner or manager PIN verification failed');
    const prior=await db.prepare(`SELECT id,proposal_uuid,requester_user_id,requester_device_id,expected_revision,
      canonical_payload_json,state,expires_at,decision_result_json
      FROM order_amendment_proposals
      WHERE business_id=? AND outlet_id=? AND order_id=? AND id=?`)
      .bind(p.businessId,p.outletId,orderId,proposalId)
      .first<{id:string;proposal_uuid:string;requester_user_id:string;requester_device_id:string;expected_revision:number;
        canonical_payload_json:string;state:string;expires_at:string;decision_result_json:string|null}>();
    if(!prior)return fail(c,404,'proposal not found');
    if(prior.state==='accepted'&&prior.decision_result_json){
      return c.json({...JSON.parse(prior.decision_result_json),replayed:true});
    }
    if(prior.state!=='awaiting_manager')return fail(c,409,`proposal is already ${prior.state}`);
    const now=new Date().toISOString();
    if(prior.expires_at<=now){
      await db.prepare(`UPDATE order_amendment_proposals SET state='expired',updated_at=?,terminal_reason='expired'
        WHERE business_id=? AND id=? AND state='awaiting_manager'`).bind(now,p.businessId,proposalId).run();
      return fail(c,410,'proposal has expired');
    }
    if(auth.actorUserId===prior.requester_user_id)return fail(c,403,'the requesting staff member cannot approve their own proposal');
    const requester=await db.prepare(`SELECT 1 AS active FROM staff_users u
      JOIN staff_outlet_access a ON a.business_id=u.business_id AND a.staff_user_id=u.id AND a.outlet_id=?
      JOIN pos_devices d ON d.business_id=u.business_id AND d.id=? AND d.staff_user_id=u.id AND d.outlet_id=a.outlet_id
      JOIN auth_sessions s ON s.business_id=u.business_id AND s.staff_user_id=u.id AND s.device_id=d.id AND s.outlet_id=a.outlet_id
      WHERE u.business_id=? AND u.id=? AND u.status='active' AND u.role IN ('waiter','cashier')
        AND d.revoked_at IS NULL AND s.revoked_at IS NULL AND s.expires_at>?`)
      .bind(p.outletId,prior.requester_device_id,p.businessId,prior.requester_user_id,now)
      .first<{active:number}>();
    if(!requester)return fail(c,409,'requester session or paired device is no longer active');
    const order=await db.prepare(`SELECT status,revision_number FROM orders
      WHERE business_id=? AND outlet_id=? AND id=?`).bind(p.businessId,p.outletId,orderId)
      .first<{status:string;revision_number:number}>();
    if(!order||!['open','submitted'].includes(order.status)){
      await db.prepare(`UPDATE order_amendment_proposals SET state='stale',updated_at=?,terminal_reason='order_ineligible'
        WHERE business_id=? AND id=? AND state='awaiting_manager'`).bind(now,p.businessId,proposalId).run();
      return fail(c,409,'order is no longer eligible; proposal marked stale');
    }
    if(order.revision_number!==prior.expected_revision){
      await db.prepare(`UPDATE order_amendment_proposals SET state='stale',updated_at=?,terminal_reason='order_revision_changed'
        WHERE business_id=? AND id=? AND state='awaiting_manager'`).bind(now,p.businessId,proposalId).run();
      return fail(c,409,'order revision changed; proposal marked stale');
    }
    const payment=await db.prepare(`SELECT id FROM payments WHERE business_id=? AND order_id=? AND status='recorded' LIMIT 1`)
      .bind(p.businessId,orderId).first();
    const receipt=await db.prepare(`SELECT id FROM receipt_issuances WHERE business_id=? AND outlet_id=? AND order_id=? LIMIT 1`)
      .bind(p.businessId,p.outletId,orderId).first();
    if(payment||receipt){
      await db.prepare(`UPDATE order_amendment_proposals SET state='stale',updated_at=?,terminal_reason='order_settled'
        WHERE business_id=? AND outlet_id=? AND order_id=? AND id=? AND state='awaiting_manager'`)
        .bind(now,p.businessId,p.outletId,orderId,proposalId).run();
      return fail(c,409,'orders with recorded payments or issued receipts cannot be amended; proposal marked stale');
    }
    let payload:Record<string,unknown>;
    try{payload=JSON.parse(prior.canonical_payload_json) as Record<string,unknown>;}catch{return fail(c,409,'proposal payload is invalid');}
    let amendment;
    try{amendment=normalizeSavedOrderAmendment({...payload,amendment_id:prior.proposal_uuid,pin:body.pin} as AmendmentBody);}
    catch(error){return fail(c,409,error instanceof Error?error.message:'proposal payload is invalid');}
    return applySavedOrderAmendment(c,p,amendment,auth,{
      proposalId:prior.id,proposalUuid:prior.proposal_uuid,requesterUserId:prior.requester_user_id,
    });
  });

  app.post('/orders/:orderId/amendment-proposals/:proposalId/reject', async c => {
    const p=c.get('principal'),db=c.env.DB,orderId=c.req.param('orderId'),proposalId=c.req.param('proposalId');
    let body:{manager_user_id?:string;pin?:string;reason?:string};
    try{body=await c.req.json<{manager_user_id?:string;pin?:string;reason?:string}>();}catch{return fail(c,400,'manager identity, PIN and rejection reason are required');}
    if(typeof body.manager_user_id!=='string'||typeof body.pin!=='string'||!/^\d{6,12}$/.test(body.pin)||
      typeof body.reason!=='string'||body.reason.trim().length<1||body.reason.trim().length>500)
      return fail(c,400,'manager identity, a valid 6–12 digit PIN and 1–500 character reason are required');
    const auth=await reauthorizeManagerApproval(db,p,body.manager_user_id,body.pin);
    if(!auth.authorized)return fail(c,auth.reason==='locked'?429:403,
      auth.reason==='locked'?'manager PIN is temporarily locked':'current owner or manager PIN verification failed');
    const proposal=await db.prepare(`SELECT id,requester_user_id,requester_device_id,state,expires_at,decision_result_json
      FROM order_amendment_proposals WHERE business_id=? AND outlet_id=? AND order_id=? AND id=?`)
      .bind(p.businessId,p.outletId,orderId,proposalId)
      .first<{id:string;requester_user_id:string;requester_device_id:string;state:string;expires_at:string;decision_result_json:string|null}>();
    if(!proposal)return fail(c,404,'proposal not found');
    if(auth.actorUserId===proposal.requester_user_id)return fail(c,403,'the requesting staff member cannot decide their own proposal');
    if(proposal.state==='rejected'&&proposal.decision_result_json)return c.json({...JSON.parse(proposal.decision_result_json),replayed:true});
    if(proposal.state!=='awaiting_manager')return fail(c,409,`proposal is already ${proposal.state}`);
    const now=new Date().toISOString();
    if(proposal.expires_at<=now){
      await db.prepare(`UPDATE order_amendment_proposals SET state='expired',updated_at=?,terminal_reason='expired'
        WHERE business_id=? AND id=? AND state='awaiting_manager'`).bind(now,p.businessId,proposalId).run();
      return fail(c,410,'proposal has expired');
    }
    if(auth.actorUserId===proposal.requester_user_id)return fail(c,403,'the requesting staff member cannot decide their own proposal');
    const requester=await db.prepare(`SELECT 1 AS active FROM staff_users u
      JOIN staff_outlet_access a ON a.business_id=u.business_id AND a.staff_user_id=u.id AND a.outlet_id=?
      JOIN pos_devices d ON d.business_id=u.business_id AND d.id=? AND d.staff_user_id=u.id AND d.outlet_id=a.outlet_id
      JOIN auth_sessions s ON s.business_id=u.business_id AND s.staff_user_id=u.id AND s.device_id=d.id AND s.outlet_id=a.outlet_id
      WHERE u.business_id=? AND u.id=? AND u.status='active' AND u.role IN ('waiter','cashier')
        AND d.revoked_at IS NULL AND s.revoked_at IS NULL AND s.expires_at>?`)
      .bind(p.outletId,proposal.requester_device_id,p.businessId,proposal.requester_user_id,now).first<{active:number}>();
    if(!requester)return fail(c,409,'requester or paired device is no longer active');
    const result={proposal_id:proposal.id,state:'rejected',rejected_at:now};
    const statements=[
      db.prepare(`UPDATE order_amendment_proposals SET state='rejected',updated_at=?,terminal_reason=?,
        decided_by_user_id=?,decided_by_device_id=?,decision_at=?,decision_result_json=?
        WHERE business_id=? AND outlet_id=? AND order_id=? AND id=? AND state='awaiting_manager' AND expires_at>?`)
        .bind(now,body.reason.trim(),auth.actorUserId,p.deviceId,now,JSON.stringify(result),p.businessId,p.outletId,orderId,proposalId,now),
      db.prepare(`INSERT INTO audit_events
        (id,business_id,outlet_id,actor_user_id,event_type,entity_type,entity_id,metadata_json)
        SELECT ?,?,?,?,?,?,?,? WHERE EXISTS (
          SELECT 1 FROM order_amendment_proposals WHERE business_id=? AND id=?
            AND state='rejected' AND decided_by_user_id=? AND decision_at=?
        )`).bind(crypto.randomUUID(),p.businessId,p.outletId,proposal.requester_user_id,
          'order.amendment.proposal.rejected','order_amendment_proposal',proposal.id,
          JSON.stringify({order_id:orderId,approver_user_id:auth.actorUserId,approver_role:auth.actorRole,
            reason:body.reason.trim()}),p.businessId,proposal.id,auth.actorUserId,now),
      db.prepare(`INSERT INTO audit_events
        (id,business_id,outlet_id,actor_user_id,event_type,entity_type,entity_id,metadata_json)
        SELECT ?,?,?,?,?,?,?,? WHERE EXISTS (
          SELECT 1 FROM order_amendment_proposals WHERE business_id=? AND id=?
            AND state='rejected' AND decided_by_user_id=? AND decision_at=?
        )`).bind(crypto.randomUUID(),p.businessId,p.outletId,auth.actorUserId,
          'order.amendment.proposal.decision_authorized','order_amendment_proposal',proposal.id,
          JSON.stringify({order_id:orderId,requester_user_id:proposal.requester_user_id,
            decision:'rejected',reason:body.reason.trim()}),p.businessId,proposal.id,auth.actorUserId,now),
    ];
    const batch=await db.batch(statements);
    if(Number(batch[0]?.meta?.changes??0)!==1)return fail(c,409,'proposal was decided or expired concurrently');
    return c.json(result,200);
  });

}
