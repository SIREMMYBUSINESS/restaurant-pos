import { Hono, type Context } from 'hono';
import { authenticate, type AuthEnv, type AuthPrincipal } from './auth';
import { calculateOrderTax } from './tax';

type OrderBody = {
  operation_id?: string;
  order_type?: 'dine_in' | 'takeaway' | 'delivery';
  dining_table_id?: string | null;
  notes?: string | null;
  lines?: Array<{ item_id?: string; quantity?: number; modifiers?: string[]; notes?: string | null }>;
};
type CatalogItem = {
  id: string; name: string; sku: string | null; price_minor: number;
  tax_rate_bps: number; tax_name: string; tax_rate_override_bps: number | null;
  preparation_station: 'kitchen' | 'bar' | 'other'; active: number; category_id: string;
};
type Outlet = {
  currency: string; currency_decimals: number; tax_mode: 'inclusive' | 'exclusive';
  default_tax_rate_bps: number; tax_name: string; service_charge_bps: number;
  service_charge_taxable: number; country_code: string; market_pack_version: string;
  tax_registration_number: string | null;
};
type Modifier = { id: string; group_id: string; group_name: string; name: string; price_delta_minor: number;
  min_select: number; max_select: number; required: number; };
const encoder = new TextEncoder();
async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(value));
  return [...new Uint8Array(digest)].map((v) => v.toString(16).padStart(2, '0')).join('');
}
function fail(c: Context<AuthEnv>, status: 400 | 401 | 403 | 404 | 409 | 422 | 500, error: string) {
  return c.json({ error }, status);
}
function normalizeBody(body: OrderBody) {
  if (!body || typeof body !== 'object' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(body.operation_id ?? '')) {
    throw new TypeError('operation_id must be a UUID');
  }
  if (!['dine_in', 'takeaway', 'delivery'].includes(body.order_type ?? '')) {
    throw new TypeError('order_type is invalid');
  }
  // D1 permits at most 100 bound parameters per query. The item lookup binds
  // business_id + outlet_id + one placeholder per distinct item (98 max).
  if (!Array.isArray(body.lines) || body.lines.length < 1 || body.lines.length > 100) {
    throw new TypeError('lines must contain between 1 and 100 entries');
  }
  const lines = body.lines.map((line) => {
    if (!line || typeof line.item_id !== 'string' || !line.item_id || line.item_id.length > 128 ||
        !Number.isSafeInteger(line.quantity) || (line.quantity as number) < 1 || (line.quantity as number) > 999 ||
        (line.modifiers !== undefined && (!Array.isArray(line.modifiers) ||
          line.modifiers.length > 30 || line.modifiers.some((id) => typeof id !== 'string' || !id)))) {
      throw new TypeError('order line is invalid');
    }
    const modifiers = [...(line.modifiers ?? [])].sort();
    if (new Set(modifiers).size !== modifiers.length) throw new TypeError('duplicate modifier option');
    const notes = typeof line.notes === 'string' ? line.notes.slice(0, 500) : null;
    return { item_id: line.item_id, quantity: line.quantity as number, modifiers, notes };
  });
  const distinctItemIds = new Set(lines.map((line) => line.item_id));
  if (distinctItemIds.size > 98) {
    throw new TypeError('an order may contain at most 98 distinct menu items');
  }
  // The modifier lookup binds business_id + one placeholder per option (99 max).
  const distinctModifierIds = new Set(lines.flatMap((line) => line.modifiers));
  if (distinctModifierIds.size > 99) {
    throw new TypeError('an order may contain at most 99 distinct modifier options');
  }
  return {
    operation_id: body.operation_id!.toLowerCase(),
    order_type: body.order_type!,
    dining_table_id: typeof body.dining_table_id === 'string' ? body.dining_table_id : null,
    notes: typeof body.notes === 'string' ? body.notes.slice(0, 1000) : null,
    lines,
  };
}
function requireOrderRole(principal: AuthPrincipal) {
  return ['owner', 'manager', 'cashier', 'waiter'].includes(principal.role);
}

export function registerOrderRoutes(app: Hono<AuthEnv>) {
  const guard = async (c: Context<AuthEnv>, next: () => Promise<void>) => {
    const principal = await authenticate(c);
    if (!principal) return fail(c, 401, 'unauthorized');
    if (!requireOrderRole(principal)) return fail(c, 403, 'forbidden');
    c.set('principal', principal);
    return next();
  };
  app.use('/orders', guard);
  app.use('/orders/*', guard);

  app.post('/orders', async (c) => {
    let body: ReturnType<typeof normalizeBody>;
    try {
      body = normalizeBody(await c.req.json<OrderBody>());
    } catch (error) {
      return fail(c, 400, error instanceof Error ? error.message : 'invalid request');
    }
    const p = c.get('principal');
    if (body.order_type === 'dine_in' && !body.dining_table_id) return fail(c, 400, 'dining_table_id is required for dine-in orders');
    if (body.order_type !== 'dine_in' && body.dining_table_id) return fail(c, 400, 'dining_table_id is only valid for dine-in orders');

    // Hash the normalized semantic payload, not raw JSON whitespace or property order.
    const payloadHash = await sha256(JSON.stringify({
      order_type: body.order_type, dining_table_id: body.dining_table_id,
      notes: body.notes, lines: body.lines,
    }));
    const db = c.env.DB;
    if (!p.deviceId) return fail(c, 403, 'a registered device session is required for order sync');
    const existing = await db.prepare(`SELECT outlet_id, payload_hash, state, result_json
      FROM sync_operations WHERE business_id=? AND device_id=? AND operation_id=?`)
      .bind(p.businessId, p.deviceId, body.operation_id).first<{
        outlet_id: string; payload_hash: string; state: string; result_json: string | null;
      }>();
    if (existing) {
      if (existing.outlet_id !== p.outletId || existing.payload_hash !== payloadHash ||
          existing.state !== 'succeeded' || !existing.result_json) {
        return fail(c, 409, 'operation_id already exists with a different or incomplete operation');
      }
      return c.json({ ...JSON.parse(existing.result_json), replayed: true });
    }
    const outlet = await db.prepare(`SELECT o.currency,o.currency_decimals,o.tax_mode,o.default_tax_rate_bps,
        o.tax_name,o.service_charge_bps,o.service_charge_taxable,b.country_code,b.market_pack_version,
        o.tax_registration_number
      FROM outlets o JOIN businesses b ON b.id=o.business_id
      WHERE o.business_id=? AND o.id=? AND o.status='active' AND b.status='active'`)
      .bind(p.businessId, p.outletId).first<Outlet>();
    if (!outlet) return fail(c, 403, 'outlet unavailable');

    if (body.dining_table_id) {
      const table = await db.prepare(`SELECT id FROM dining_tables
        WHERE business_id=? AND outlet_id=? AND id=? AND active=1`)
        .bind(p.businessId, p.outletId, body.dining_table_id).first();
      if (!table) return fail(c, 422, 'dining table is not available at this outlet');
    }

    const itemIds = [...new Set(body.lines.map((line) => line.item_id))];
    const placeholders = itemIds.map(() => '?').join(',');
    const itemRows = await db.prepare(`SELECT i.id,i.name,i.sku,i.price_minor,i.tax_rate_bps,i.tax_name,
        i.tax_rate_override_bps,i.preparation_station,i.active,i.category_id
      FROM menu_items i JOIN menu_categories c
        ON c.business_id=i.business_id AND c.id=i.category_id
      WHERE i.business_id=? AND i.active=1 AND c.active=1
        AND (c.outlet_id IS NULL OR c.outlet_id=?)
        AND i.id IN (${placeholders})`)
      .bind(p.businessId, p.outletId, ...itemIds).all<CatalogItem>();
    const items = new Map((itemRows.results ?? []).map((item) => [item.id, item]));
    if (items.size !== itemIds.length) return fail(c, 422, 'one or more items are unavailable at this outlet');

    const optionIds = [...new Set(body.lines.flatMap((line) => line.modifiers))];
    const modifiers = new Map<string, Modifier>();
    if (optionIds.length) {
      const optionPlaceholders = optionIds.map(() => '?').join(',');
      const optionRows = await db.prepare(`SELECT o.id,o.group_id,g.name AS group_name,o.name,
          o.price_delta_minor,g.min_select,g.max_select,g.required
        FROM modifier_options o JOIN modifier_groups g
          ON g.business_id=o.business_id AND g.id=o.group_id
        WHERE o.business_id=? AND o.active=1 AND o.id IN (${optionPlaceholders})`)
        .bind(p.businessId, ...optionIds).all<Modifier>();
      for (const option of optionRows.results ?? []) modifiers.set(option.id, option);
      if (modifiers.size !== optionIds.length) return fail(c, 422, 'one or more modifier options are unavailable');
    }

    const prepared = body.lines.map((line) => {
      const item = items.get(line.item_id)!;
      const selected = line.modifiers.map((id) => modifiers.get(id)!);
      const rate = item.tax_rate_override_bps ?? (item.tax_rate_bps > 0 ? item.tax_rate_bps : outlet.default_tax_rate_bps);
      const unitPrice = item.price_minor;
      const modifierUnit = selected.reduce((sum, option) => sum + option.price_delta_minor, 0);
      const lineGross = (unitPrice + modifierUnit) * line.quantity;
      if (!Number.isSafeInteger(lineGross) || lineGross < 0) throw new RangeError('line total exceeds supported amount');
      return { ...line, item, selected, rate, lineGross, unitPrice, modifierUnit };
    });
    if (prepared.some((line) => !line)) return fail(c, 422, 'invalid modifier selection');

    // Validate every selected modifier group against the actual item/group association and cardinality.
    for (const line of prepared) {
      const associationRows = await db.prepare(`SELECT g.id,g.min_select,g.max_select,g.required
        FROM item_modifier_groups img JOIN modifier_groups g
          ON g.business_id=img.business_id AND g.id=img.modifier_group_id
        WHERE img.business_id=? AND img.item_id=?`)
        .bind(p.businessId, line!.item.id).all<{ id: string; min_select: number; max_select: number; required: number }>();
      const allowed = new Map((associationRows.results ?? []).map((row) => [row.id, row]));
      const counts = new Map<string, number>();
      for (const option of line!.selected) {
        if (!allowed.has(option.group_id)) return fail(c, 422, 'modifier is not available for selected item');
        counts.set(option.group_id, (counts.get(option.group_id) ?? 0) + 1);
      }
      for (const group of allowed.values()) {
        const count = counts.get(group.id) ?? 0;
        if (count < group.min_select || count > group.max_select || (group.required && count === 0)) {
          return fail(c, 422, 'modifier selection does not satisfy group requirements');
        }
      }
    }

    let tax;
    try {
      tax = calculateOrderTax({
        lines: prepared.map((line) => ({
          amountMinor: line!.lineGross,
          rateBps: line!.rate,
          taxName: line!.item.tax_name === 'Tax' ? outlet.tax_name : line!.item.tax_name,
        })),
        taxMode: outlet.tax_mode,
        serviceChargeBps: outlet.service_charge_bps,
        serviceChargeTaxable: outlet.service_charge_taxable === 1,
        serviceChargeTaxRateBps: outlet.default_tax_rate_bps,
        serviceChargeTaxName: outlet.tax_name,
      });
    } catch {
      return fail(c, 422, 'order totals exceed supported limits');
    }
    const orderId = crypto.randomUUID();
    const now = new Date().toISOString();
    const orderNumber = `POS-${Date.now().toString(36).toUpperCase()}-${orderId.slice(0, 8).toUpperCase()}`;
    const taxTotal = tax.taxMinor;
    const resultBody = {
      operation_id: body.operation_id, order_id: orderId, order_number: orderNumber,
      status: 'submitted', currency: outlet.currency, subtotal_minor: tax.subtotalMinor,
      service_charge_minor: tax.serviceChargeMinor, tax_minor: taxTotal,
      total_minor: tax.totalMinor, created_at: now,
    };
    const statements = [
      db.prepare(`INSERT INTO sync_operations
        (id,business_id,outlet_id,device_id,operation_id,operation_type,payload_hash,state)
        VALUES (?,?,?,?,?,'create_order',?,'processing')`)
        .bind(crypto.randomUUID(), p.businessId, p.outletId, p.deviceId, body.operation_id, payloadHash),
      db.prepare(`INSERT INTO orders
        (id,business_id,outlet_id,client_uuid,order_number,order_type,dining_table_id,status,currency,
         subtotal_minor,tax_minor,discount_minor,total_minor,notes,created_by,tax_mode,service_charge_minor,
         market_country_code_snapshot,market_pack_version_snapshot,tax_registration_number_snapshot)
        VALUES (?,?,?,?,?,?,?,'submitted',?,?,?,?,?,?,?,?,?,?,?,?)`)
        .bind(orderId, p.businessId, p.outletId, body.operation_id, orderNumber, body.order_type,
          body.dining_table_id, outlet.currency, tax.subtotalMinor, taxTotal, 0, tax.totalMinor,
          body.notes, p.staffUserId, outlet.tax_mode, tax.serviceChargeMinor, outlet.country_code,
          outlet.market_pack_version, outlet.tax_registration_number),
    ];
    const orderLineIds = prepared.map(() => crypto.randomUUID());
    prepared.forEach((line, index) => {
      const lineId = orderLineIds[index];
      statements.push(db.prepare(`INSERT INTO order_lines
        (id,business_id,order_id,item_id,item_name_snapshot,sku_snapshot,quantity,unit_price_minor,
         tax_rate_bps,line_total_minor,preparation_station,notes,tax_name_snapshot)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .bind(lineId, p.businessId, orderId, line!.item.id, line!.item.name, line!.item.sku,
          line!.quantity, line!.unitPrice, line!.rate, line!.lineGross, line!.item.preparation_station,
          line!.notes, line!.item.tax_name === 'Tax' ? outlet.tax_name : line!.item.tax_name));
      for (const option of line!.selected) {
        statements.push(db.prepare(`INSERT INTO order_line_modifiers
          (id,business_id,order_line_id,option_id,option_name_snapshot,price_delta_minor)
          VALUES (?,?,?,?,?,?)`)
          .bind(crypto.randomUUID(), p.businessId, lineId, option.id, option.name, option.price_delta_minor));
      }
    });
    for (const taxRow of tax.breakdown) {
      statements.push(db.prepare(`INSERT INTO order_taxes
        (business_id,order_id,tax_name_snapshot,rate_bps,taxable_net_minor,tax_minor)
        VALUES (?,?,?,?,?,?)`)
        .bind(p.businessId, orderId, taxRow.taxName, taxRow.rateBps, taxRow.taxableNetMinor, taxRow.taxMinor));
    }
    const stationLines = new Map<string, Array<{ orderLineId: string; quantity: number }>>();
    prepared.forEach((line, index) => {
      const station = line!.item.preparation_station;
      const group = stationLines.get(station) ?? [];
      group.push({ orderLineId: orderLineIds[index], quantity: line!.quantity });
      stationLines.set(station, group);
    });
    for (const [station, lines] of stationLines) {
      const ticketId = crypto.randomUUID();
      statements.push(db.prepare(`INSERT INTO kitchen_tickets(id,business_id,outlet_id,order_id,station,status)
        VALUES (?,?,?,?,?,'queued')`).bind(ticketId, p.businessId, p.outletId, orderId, station));
      for (const ticketLine of lines) {
        statements.push(db.prepare(`INSERT INTO kitchen_ticket_lines(business_id,ticket_id,order_line_id,quantity,item_name_snapshot,notes_snapshot,preparation_station_snapshot,modifiers_snapshot_json)
          VALUES (?,?,?,?,?,?,?,?)`).bind(p.businessId, ticketId, ticketLine.orderLineId, ticketLine.quantity,
            prepared.find((line,index)=>orderLineIds[index]===ticketLine.orderLineId)!.item.name,
            prepared.find((line,index)=>orderLineIds[index]===ticketLine.orderLineId)!.notes,
            station, JSON.stringify(prepared.find((line,index)=>orderLineIds[index]===ticketLine.orderLineId)!.selected.map(option=>({name:option.name,price_delta_minor:option.price_delta_minor})))));
      }
    }
    statements.push(db.prepare(`INSERT INTO audit_events
      (id,business_id,outlet_id,actor_user_id,event_type,entity_type,entity_id,metadata_json)
      VALUES (?,?,?,?,?,?,?,?)`).bind(crypto.randomUUID(), p.businessId, p.outletId, p.staffUserId,
        'order.created', 'order', orderId, JSON.stringify({ operation_id: body.operation_id, device_id: p.deviceId })));
    statements.push(db.prepare(`UPDATE sync_operations SET state='succeeded',result_json=?,completed_at=?
      WHERE business_id=? AND device_id=? AND operation_id=? AND state='processing'`)
      .bind(JSON.stringify(resultBody), now, p.businessId, p.deviceId, body.operation_id));

    try {
      await db.batch(statements);
      return c.json({ ...resultBody, replayed: false }, 201);
    } catch {
      // A concurrent request may win the unique operation key. Re-read and replay only an exact match.
      const winner = await db.prepare(`SELECT outlet_id,payload_hash,state,result_json FROM sync_operations
        WHERE business_id=? AND device_id=? AND operation_id=?`)
        .bind(p.businessId, p.deviceId, body.operation_id).first<{
          outlet_id: string; payload_hash: string; state: string; result_json: string | null;
        }>();
      if (winner?.outlet_id === p.outletId && winner.payload_hash === payloadHash &&
          winner.state === 'succeeded' && winner.result_json) {
        return c.json({ ...JSON.parse(winner.result_json), replayed: true });
      }
      return fail(c, 409, 'order operation conflicted; retry with the same operation_id and payload');
    }
  });

  // Cash is the only tender treated as verified in this release. The cashier
  // explicitly confirms physical receipt; the server records it only against
  // an already accepted order and protects retries with a stable idempotency key.
  app.post('/orders/:orderId/payments/cash', async (c) => {
    const p = c.get('principal');
    const orderId = c.req.param('orderId');
    if (!orderId || orderId.length > 128) return fail(c, 400, 'order id is invalid');
    const body = await c.req.json<{ amount_minor?: number; idempotency_key?: string; cash_collected?: boolean }>()
      .catch((): { amount_minor?: number; idempotency_key?: string; cash_collected?: boolean } => ({}));
    if (!body || typeof body !== 'object' || body.cash_collected !== true || !Number.isSafeInteger(body.amount_minor) ||
        (body.amount_minor as number) < 1 || (body.amount_minor as number) > Number.MAX_SAFE_INTEGER ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(body.idempotency_key ?? '')) {
      return fail(c, 400, 'cash_collected, a positive amount_minor and UUID idempotency_key are required');
    }
    const db = c.env.DB;
    const key = body.idempotency_key!.toLowerCase();
    const existing = await db.prepare(`SELECT id,order_id,amount_minor,method,status
      FROM payments WHERE business_id=? AND idempotency_key=?`)
      .bind(p.businessId, key).first<{ id: string; order_id: string; amount_minor: number; method: string; status: string }>();
    if (existing) {
      if (existing.order_id !== orderId || existing.amount_minor !== body.amount_minor ||
          existing.method !== 'cash' || existing.status !== 'recorded') {
        return fail(c, 409, 'cash payment idempotency key conflicts with an existing payment');
      }
      const current = await db.prepare('SELECT status FROM orders WHERE business_id=? AND outlet_id=? AND id=?')
        .bind(p.businessId, p.outletId, orderId).first<{ status: string }>();
      return c.json({ payment_id: existing.id, order_id: orderId, amount_minor: existing.amount_minor,
        method: 'cash', status: 'recorded', order_status: current?.status ?? 'unknown', replayed: true });
    }
    const order = await db.prepare(`SELECT id,total_minor,currency,status FROM orders
      WHERE business_id=? AND outlet_id=? AND id=?`)
      .bind(p.businessId, p.outletId, orderId)
      .first<{ id: string; total_minor: number; currency: string; status: string }>();
    if (!order) return fail(c, 404, 'accepted order not found');
    if (order.status !== 'submitted' && order.status !== 'partially_paid') {
      return fail(c, 409, 'order is not accepting additional payment');
    }
    const paid = await db.prepare(`SELECT COALESCE(SUM(amount_minor),0) AS amount
      FROM payments WHERE business_id=? AND order_id=? AND status='recorded'`)
      .bind(p.businessId, orderId).first<{ amount: number }>();
    if ((paid?.amount ?? 0) + (body.amount_minor as number) > order.total_minor) {
      return fail(c, 422, 'cash payment exceeds the outstanding order balance');
    }
    const paymentId = crypto.randomUUID();
    const now = new Date().toISOString();
    try {
      await db.batch([
        db.prepare(`INSERT INTO payments
          (id,business_id,order_id,amount_minor,currency,method,status,provider,idempotency_key,received_by)
          VALUES (?,?,?,?,?,'cash','recorded','manual-cash',?,?)`)
          .bind(paymentId, p.businessId, orderId, body.amount_minor, order.currency, key, p.staffUserId),
        db.prepare(`UPDATE orders SET status=CASE WHEN
            (SELECT COALESCE(SUM(amount_minor),0) FROM payments
              WHERE business_id=? AND order_id=? AND status='recorded') >= total_minor
          THEN 'paid' ELSE 'partially_paid' END, updated_at=?
          WHERE business_id=? AND outlet_id=? AND id=? AND status IN ('submitted','partially_paid')`)
          .bind(p.businessId, orderId, now, p.businessId, p.outletId, orderId),
        db.prepare(`INSERT INTO audit_events
          (id,business_id,outlet_id,actor_user_id,event_type,entity_type,entity_id,metadata_json)
          VALUES (?,?,?,?,?,?,?,?)`)
          .bind(crypto.randomUUID(), p.businessId, p.outletId, p.staffUserId, 'payment.cash_recorded',
            'payment', paymentId, JSON.stringify({ order_id: orderId, amount_minor: body.amount_minor, idempotency_key: key })),
      ]);
      const updated = await db.prepare('SELECT status FROM orders WHERE business_id=? AND outlet_id=? AND id=?')
        .bind(p.businessId, p.outletId, orderId).first<{ status: string }>();
      return c.json({ payment_id: paymentId, order_id: orderId, amount_minor: body.amount_minor,
        method: 'cash', status: 'recorded', order_status: updated?.status ?? 'unknown', replayed: false }, 201);
    } catch {
      const winner = await db.prepare(`SELECT id,order_id,amount_minor,method,status
        FROM payments WHERE business_id=? AND idempotency_key=?`)
        .bind(p.businessId, key).first<{ id: string; order_id: string; amount_minor: number; method: string; status: string }>();
      if (winner?.order_id === orderId && winner.amount_minor === body.amount_minor &&
          winner.method === 'cash' && winner.status === 'recorded') {
        const current = await db.prepare('SELECT status FROM orders WHERE business_id=? AND outlet_id=? AND id=?')
          .bind(p.businessId, p.outletId, orderId).first<{ status: string }>();
        return c.json({ payment_id: winner.id, order_id: orderId, amount_minor: winner.amount_minor,
          method: 'cash', status: 'recorded', order_status: current?.status ?? 'unknown', replayed: true });
      }
      return fail(c, 409, 'cash payment conflicted; retry with the same idempotency_key');
    }
  });

}
