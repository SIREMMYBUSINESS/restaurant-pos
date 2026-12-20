import { Hono, type Context } from 'hono';
import { authenticate, type AuthEnv, type AuthPrincipal } from './auth';

type TicketStatus = 'queued' | 'preparing' | 'ready' | 'served' | 'cancelled';
const TICKET_STATUSES: TicketStatus[] = ['queued', 'preparing', 'ready', 'served', 'cancelled'];
const ACTIVE_STATUSES: TicketStatus[] = ['queued', 'preparing', 'ready'];
const PAGE_DEFAULT = 40;
const PAGE_MAX = 50;

function fail(c: Context<AuthEnv>, status: 400 | 401 | 403 | 404 | 409, error: string) {
  return c.json({ error }, status);
}

function canReadKds(principal: AuthPrincipal) {
  return ['owner', 'manager', 'kitchen', 'waiter'].includes(principal.role);
}
function canAdvance(principal: AuthPrincipal, from: TicketStatus, to: TicketStatus) {
  if (principal.role === 'owner' || principal.role === 'manager') {
    return (from === 'queued' && to === 'preparing') ||
      (from === 'preparing' && to === 'ready') || (from === 'ready' && to === 'served');
  }
  if (principal.role === 'kitchen') {
    return (from === 'queued' && to === 'preparing') || (from === 'preparing' && to === 'ready');
  }
  return principal.role === 'waiter' && from === 'ready' && to === 'served';
}
type TicketRow = {
  id: string; station: string; status: TicketStatus; created_at: string; updated_at: string;
  order_id: string; order_number: string; order_type: string; order_notes: string | null;
  order_created_at: string; table_name: string | null;
};
type TicketLineRow = {
  ticket_id: string; order_line_id: string; quantity: number; item_name_snapshot: string;
  notes: string | null; preparation_station: string;
};
type ModifierRow = { order_line_id: string; option_name_snapshot: string; price_delta_minor: number };
type KitchenAmendmentEventRow = {
  id: string; order_id: string; amendment_row_id: string; event_index: number;
  ticket_id: string | null; order_line_id: string | null; event_kind: string;
  before_snapshot_json: string | null; after_snapshot_json: string | null; created_at: string;
  actor_user_id?: string; actor_display_name?: string; actor_role?: string; authorized_at?: string;
};
function parseSnapshot(value: string | null): unknown {
  if (value === null) return null;
  try { return JSON.parse(value) as unknown; } catch { return null; }
}
export function kitchenCorrectionLabel(kind: string): 'ADDED' | 'CANCELLED' | 'EDITED / CORRECTED' | 'ORDER UPDATED' {
  if (kind === 'line_added') return 'ADDED';
  if (kind === 'line_removed') return 'CANCELLED';
  if (kind === 'order_details_changed') return 'ORDER UPDATED';
  return 'EDITED / CORRECTED';
}

export function groupKitchenAmendmentEvents(events: KitchenAmendmentEventRow[]) {
  const orderCorrections = new Map<string, Array<Record<string, unknown>>>();
  const ticketCorrections = new Map<string, Array<Record<string, unknown>>>();
  for (const event of events) {
    const correction = {
      id: event.id, amendment_id: event.amendment_row_id, event_index: event.event_index,
      kind: event.event_kind, label: kitchenCorrectionLabel(event.event_kind), order_line_id: event.order_line_id,
      before: parseSnapshot(event.before_snapshot_json),
      after: parseSnapshot(event.after_snapshot_json), created_at: event.created_at,
      actor: event.actor_user_id ? { user_id: event.actor_user_id, display_name: event.actor_display_name ?? 'Staff', role: event.actor_role ?? null } : null,
      authorized_at: event.authorized_at ?? event.created_at,
    };
    if (event.ticket_id === null) {
      const list = orderCorrections.get(event.order_id) ?? [];
      list.push(correction);
      orderCorrections.set(event.order_id, list);
    } else {
      const list = ticketCorrections.get(event.ticket_id) ?? [];
      list.push(correction);
      ticketCorrections.set(event.ticket_id, list);
    }
  }
  return { orderCorrections, ticketCorrections };
}

export function registerKdsRoutes(app: Hono<AuthEnv>) {
  const guard = async (c: Context<AuthEnv>, next: () => Promise<void>) => {
    const principal = await authenticate(c);
    if (!principal) return fail(c, 401, 'unauthorized');
    if (!canReadKds(principal)) return fail(c, 403, 'forbidden');
    c.set('principal', principal);
    return next();
  };
  app.use('/kds', guard);
  app.use('/kds/*', guard);

  app.get('/kds/tickets', async (c) => {
    const p = c.get('principal');
    const rawLimit = c.req.query('limit');
    const limit = rawLimit === undefined ? PAGE_DEFAULT : Number(rawLimit);
    if (!Number.isInteger(limit) || limit < 1 || limit > PAGE_MAX) return fail(c, 400, `limit must be an integer from 1 to ${PAGE_MAX}`);
    const station = c.req.query('station');
    if (station !== undefined && !['kitchen', 'bar', 'other'].includes(station)) return fail(c, 400, 'station is invalid');
    const rawStatuses = c.req.query('status');
    const statuses = rawStatuses === undefined ? ACTIVE_STATUSES : rawStatuses.split(',');
    if (!statuses.length || statuses.some((value) => !TICKET_STATUSES.includes(value as TicketStatus)) ||
        new Set(statuses).size !== statuses.length) return fail(c, 400, 'status filter is invalid');
    const cursorCreatedAt = c.req.query('cursor_created_at');
    const cursorId = c.req.query('cursor_id');
    if ((cursorCreatedAt === undefined) !== (cursorId === undefined) ||
        (cursorCreatedAt !== undefined && (cursorCreatedAt.length > 40 || !cursorId || cursorId.length > 128))) {
      return fail(c, 400, 'both cursor_created_at and cursor_id are required for pagination');
    }
    const clauses = ['t.business_id=?', 't.outlet_id=?'];
    const values: unknown[] = [p.businessId, p.outletId];
    clauses.push(`t.status IN (${statuses.map(() => '?').join(',')})`);
    values.push(...statuses);
    if (station) { clauses.push('t.station=?'); values.push(station); }
    if (cursorCreatedAt !== undefined && cursorId !== undefined) {
      clauses.push('(t.created_at > ? OR (t.created_at = ? AND t.id > ?))');
      values.push(cursorCreatedAt, cursorCreatedAt, cursorId);
    }
    values.push(limit + 1);
    const rows = await c.env.DB.prepare(`SELECT t.id,t.station,t.status,t.created_at,t.updated_at,t.order_id,
        o.order_number,o.order_type,o.notes AS order_notes,o.created_at AS order_created_at,dt.name AS table_name
      FROM kitchen_tickets t
      JOIN orders o ON o.business_id=t.business_id AND o.id=t.order_id AND o.outlet_id=t.outlet_id
      LEFT JOIN dining_tables dt ON dt.business_id=o.business_id AND dt.id=o.dining_table_id
      WHERE ${clauses.join(' AND ')}
      ORDER BY t.created_at ASC,t.id ASC LIMIT ?`)
      .bind(...values).all<TicketRow>();
    const hasMore = rows.results.length > limit;
    const page = rows.results.slice(0, limit);
    if (!page.length) return c.json({ tickets: [], next_cursor: null });
    const ticketIds = page.map((ticket) => ticket.id);
    const placeholders = ticketIds.map(() => '?').join(',');
    const lineRows = await c.env.DB.prepare(`SELECT ktl.ticket_id,ktl.order_line_id,ktl.quantity,
        ol.item_name_snapshot,ol.notes,ol.preparation_station
      FROM kitchen_ticket_lines ktl
      JOIN order_lines ol ON ol.business_id=ktl.business_id AND ol.id=ktl.order_line_id
      WHERE ktl.business_id=? AND ktl.ticket_id IN (${placeholders})
      ORDER BY ktl.ticket_id,ol.id`)
      .bind(p.businessId, ...ticketIds).all<TicketLineRow>();
    const modifiersByLine = new Map<string, Array<{ name: string; price_delta_minor: number }>>();
    const modifierRows = await c.env.DB.prepare(`SELECT olm.order_line_id,olm.option_name_snapshot,olm.price_delta_minor
      FROM order_line_modifiers olm
      JOIN kitchen_ticket_lines ktl ON ktl.business_id=olm.business_id AND ktl.order_line_id=olm.order_line_id
      WHERE ktl.business_id=? AND ktl.ticket_id IN (${placeholders})
      ORDER BY olm.order_line_id,olm.id`)
      .bind(p.businessId, ...ticketIds).all<ModifierRow>();
    for (const modifier of modifierRows.results) {
      const list = modifiersByLine.get(modifier.order_line_id) ?? [];
      list.push({ name: modifier.option_name_snapshot, price_delta_minor: modifier.price_delta_minor });
      modifiersByLine.set(modifier.order_line_id, list);
    }
    const linesByTicket = new Map<string, Array<Record<string, unknown>>>();
    for (const line of lineRows.results) {
      const list = linesByTicket.get(line.ticket_id) ?? [];
      list.push({
        order_line_id: line.order_line_id, item_name: line.item_name_snapshot,
        quantity: line.quantity, notes: line.notes, preparation_station: line.preparation_station,
        modifiers: modifiersByLine.get(line.order_line_id) ?? [],
      });
      linesByTicket.set(line.ticket_id, list);
    }
    // Fetch only events belonging to this authenticated business/outlet and
    // the ticket page. Order-level changes are attached to the order once in
    // each ticket representation; ticket-level deltas stay with their ticket.
    const orderIds = [...new Set(page.map((ticket) => ticket.order_id))];
    const orderPlaceholders = orderIds.map(() => '?').join(',');
    const eventRows = await c.env.DB.prepare(`SELECT e.id,e.order_id,e.amendment_row_id,e.event_index,
        e.ticket_id,e.order_line_id,e.event_kind,e.before_snapshot_json,e.after_snapshot_json,e.created_at,
        a.actor_user_id,u.display_name AS actor_display_name,a.actor_role,a.authorization_at AS authorized_at
      FROM kitchen_amendment_events e
      JOIN order_amendments a ON a.business_id=e.business_id AND a.id=e.amendment_row_id
      JOIN staff_users u ON u.business_id=a.business_id AND u.id=a.actor_user_id
      WHERE e.business_id=? AND e.outlet_id=? AND e.order_id IN (${orderPlaceholders})
        AND (e.ticket_id IS NULL OR e.ticket_id IN (${placeholders}))
      ORDER BY e.created_at ASC,e.amendment_row_id ASC,e.event_index ASC,e.id ASC`)
      .bind(p.businessId, p.outletId, ...orderIds, ...ticketIds)
      .all<KitchenAmendmentEventRow>();
    const { orderCorrections, ticketCorrections } = groupKitchenAmendmentEvents(eventRows.results);
    const tickets = page.map((ticket) => ({
      id: ticket.id, station: ticket.station, status: ticket.status,
      created_at: ticket.created_at, updated_at: ticket.updated_at,
      order: { id: ticket.order_id, number: ticket.order_number, type: ticket.order_type,
        notes: ticket.order_notes, created_at: ticket.order_created_at, table_name: ticket.table_name,
        corrections: orderCorrections.get(ticket.order_id) ?? [] },
      lines: linesByTicket.get(ticket.id) ?? [],
      corrections: ticketCorrections.get(ticket.id) ?? [],
    }));
    const last = page[page.length - 1];
    return c.json({ tickets, next_cursor: hasMore ? { created_at: last.created_at, id: last.id } : null });
  });

  app.patch('/kds/tickets/:ticketId/status', async (c) => {
    const p = c.get('principal');
    const ticketId = c.req.param('ticketId');
    if (!ticketId || ticketId.length > 128) return fail(c, 400, 'ticket id is invalid');
    const body: { status?: string } = await c.req.json<{ status?: string }>()
      .catch((): { status?: string } => ({}));
    if (!body || typeof body.status !== 'string' || !TICKET_STATUSES.includes(body.status as TicketStatus) ||
        body.status === 'cancelled') return fail(c, 400, 'status must be preparing, ready or served');
    const nextStatus = body.status as TicketStatus;
    const ticket = await c.env.DB.prepare(`SELECT id,status FROM kitchen_tickets
      WHERE business_id=? AND outlet_id=? AND id=?`)
      .bind(p.businessId, p.outletId, ticketId).first<{ id: string; status: TicketStatus }>();
    if (!ticket) return fail(c, 404, 'ticket not found');
    if (!canAdvance(p, ticket.status, nextStatus)) return fail(c, 409, 'ticket status transition is not allowed');
    const now = new Date().toISOString();
    const results = await c.env.DB.batch([
      c.env.DB.prepare(`UPDATE kitchen_tickets SET status=?,updated_at=?
        WHERE business_id=? AND outlet_id=? AND id=? AND status=?`)
        .bind(nextStatus, now, p.businessId, p.outletId, ticketId, ticket.status),
      c.env.DB.prepare(`INSERT INTO audit_events
        (id,business_id,outlet_id,actor_user_id,event_type,entity_type,entity_id,metadata_json)
        SELECT ?,?,?,?,?,?,?,?
        WHERE EXISTS (SELECT 1 FROM kitchen_tickets
          WHERE business_id=? AND outlet_id=? AND id=? AND status=? AND updated_at=?)`)
        .bind(crypto.randomUUID(), p.businessId, p.outletId, p.staffUserId, 'kds.ticket.status_changed',
          'kitchen_ticket', ticketId, JSON.stringify({ from: ticket.status, to: nextStatus }),
          p.businessId, p.outletId, ticketId, nextStatus, now),
    ]);
    if (!results[0]?.meta?.changes) return fail(c, 409, 'ticket changed; refresh the KDS queue and retry');
    return c.json({ ticket_id: ticketId, previous_status: ticket.status, status: nextStatus, updated_at: now });
  });
  // Apply one local event to every cloud ticket from an accepted order atomically.
  app.post('/kds/reconcile-local-status', async (c) => {
    const p = c.get('principal');
    if (!p.deviceId) return fail(c, 403, 'a registered POS device is required for KDS reconciliation');
    const body = await c.req.json<{
      event_id?: string; local_ticket_id?: string; order_operation_id?: string;
      expected_version?: number; status?: string; cloud_ticket_ids?: string[];
    }>().catch(() => null);
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
    if (!body || !uuid.test(body.event_id ?? '') || !uuid.test(body.local_ticket_id ?? '') ||
        !uuid.test(body.order_operation_id ?? '') ||
        !Number.isSafeInteger(body.expected_version) || (body.expected_version ?? 0) < 1 ||
        !['preparing', 'ready', 'served'].includes(body.status ?? '') ||
        !Array.isArray(body.cloud_ticket_ids) || body.cloud_ticket_ids.length < 1 ||
        body.cloud_ticket_ids.length > 10 ||
        body.cloud_ticket_ids.some((id) => typeof id !== 'string' || !id || id.length > 128) ||
        new Set(body.cloud_ticket_ids).size !== body.cloud_ticket_ids.length) {
      return fail(c, 400, 'local KDS reconciliation payload is invalid');
    }
    const status = body.status as 'preparing' | 'ready' | 'served';
    const fromStatus: TicketStatus = status === 'preparing' ? 'queued' : status === 'ready' ? 'preparing' : 'ready';
    if (!canAdvance(p, fromStatus, status)) return fail(c, 403, 'role cannot apply this kitchen status transition');
    const ticketIds = [...body.cloud_ticket_ids].sort();
    const acceptedOrder = await c.env.DB.prepare(`SELECT o.id
      FROM orders o JOIN sync_operations s
        ON s.business_id=o.business_id AND s.outlet_id=o.outlet_id AND s.operation_id=o.client_uuid
      WHERE o.business_id=? AND o.outlet_id=? AND o.client_uuid=?
        AND s.operation_type='create_order' AND s.state='succeeded'
        AND o.status IN ('submitted','partially_paid','paid')`)
      .bind(p.businessId, p.outletId, body.order_operation_id)
      .first<{ id: string }>();
    if (!acceptedOrder) return fail(c, 404, 'cloud-accepted order not found for local operation');

    const hashes = new Map<string, string>();
    for (const cloudTicketId of ticketIds) {
      const payload = JSON.stringify({
        event_id: body.event_id, local_ticket_id: body.local_ticket_id,
        order_operation_id: body.order_operation_id, expected_version: body.expected_version,
        status, cloud_ticket_ids: ticketIds, cloud_ticket_id: cloudTicketId,
      });
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(payload));
      hashes.set(cloudTicketId, [...new Uint8Array(digest)]
        .map((value) => value.toString(16).padStart(2, '0')).join(''));
    }
    const existing = await c.env.DB.prepare(`SELECT cloud_ticket_id,payload_hash
      FROM kds_local_status_reconciliations
      WHERE business_id=? AND outlet_id=? AND event_id=?`)
      .bind(p.businessId, p.outletId, body.event_id)
      .all<{ cloud_ticket_id: string; payload_hash: string }>();
    if (existing.results.length) {
      const exact = existing.results.length === ticketIds.length &&
        existing.results.every((row) => hashes.get(row.cloud_ticket_id) === row.payload_hash);
      if (!exact) return fail(c, 409, 'local KDS event ID conflicts with a different reconciliation');
      const current = await c.env.DB.prepare(`SELECT id,status,updated_at FROM kitchen_tickets
        WHERE business_id=? AND outlet_id=? AND order_id=? AND id IN (${ticketIds.map(() => '?').join(',')})
        ORDER BY id`)
        .bind(p.businessId, p.outletId, acceptedOrder.id, ...ticketIds)
        .all<{ id: string; status: string; updated_at: string }>();
      return c.json({ event_id: body.event_id, status, replayed: true, tickets: current.results });
    }

    // expected_version is the local ticket version before this transition.
    // The cloud ledger stores one row per cloud station ticket, so count
    // distinct accepted local events to enforce a contiguous event sequence.
    const priorEvents = await c.env.DB.prepare(`SELECT COUNT(DISTINCT event_id) AS count
      FROM kds_local_status_reconciliations
      WHERE business_id=? AND outlet_id=? AND local_ticket_id=? AND order_operation_id=?`)
      .bind(p.businessId, p.outletId, body.local_ticket_id, body.order_operation_id)
      .first<{ count: number }>();
    if (Number(priorEvents?.count ?? 0) !== (body.expected_version ?? 0) - 1) {
      return fail(c, 409, 'local KDS event version is out of sequence; refresh local kitchen state');
    }

    const current = await c.env.DB.prepare(`SELECT id,status FROM kitchen_tickets
      WHERE business_id=? AND outlet_id=? AND order_id=? AND id IN (${ticketIds.map(() => '?').join(',')})
      ORDER BY id`)
      .bind(p.businessId, p.outletId, acceptedOrder.id, ...ticketIds)
      .all<{ id: string; status: TicketStatus }>();
    if (current.results.length !== ticketIds.length) return fail(c, 404, 'one or more cloud kitchen tickets were not found');
    if (current.results.some((ticket) => ticket.status !== fromStatus)) {
      return fail(c, 409, 'cloud KDS state differs from the local event predecessor; manual reconciliation required');
    }

    const now = new Date().toISOString();
    const placeholders = ticketIds.map(() => '?').join(',');
    const update = c.env.DB.prepare(`UPDATE kitchen_tickets SET status=?,updated_at=?
      WHERE business_id=? AND outlet_id=? AND order_id=? AND status=? AND id IN (${placeholders})
        AND (SELECT COUNT(*) FROM kitchen_tickets
          WHERE business_id=? AND outlet_id=? AND order_id=? AND status=? AND id IN (${placeholders}))=?`)
      .bind(status, now, p.businessId, p.outletId, acceptedOrder.id, fromStatus, ...ticketIds,
        p.businessId, p.outletId, acceptedOrder.id, fromStatus, ...ticketIds, ticketIds.length);
    const inserts = ticketIds.map((cloudTicketId) => c.env.DB.prepare(`INSERT INTO kds_local_status_reconciliations
      (business_id,outlet_id,event_id,cloud_ticket_id,local_ticket_id,order_operation_id,
       actor_device_id,expected_version,from_status,to_status,payload_hash,applied_at)
      SELECT ?,?,?,?,?,?,?,?,?,?,?,?
      WHERE EXISTS (SELECT 1 FROM kitchen_tickets
        WHERE business_id=? AND outlet_id=? AND order_id=? AND id=? AND status=? AND updated_at=?)`)
      .bind(p.businessId, p.outletId, body.event_id, cloudTicketId, body.local_ticket_id,
        body.order_operation_id, p.deviceId, body.expected_version, fromStatus, status,
        hashes.get(cloudTicketId), now,
        p.businessId, p.outletId, acceptedOrder.id, cloudTicketId, status, now));
    const audit = c.env.DB.prepare(`INSERT INTO audit_events
      (id,business_id,outlet_id,actor_user_id,event_type,entity_type,entity_id,metadata_json)
      SELECT ?,?,?,?,?,?,?,?
      WHERE (SELECT COUNT(*) FROM kds_local_status_reconciliations
        WHERE business_id=? AND outlet_id=? AND event_id=?)=?`)
      .bind(crypto.randomUUID(), p.businessId, p.outletId, p.staffUserId,
        'kds.local_status_reconciled', 'kitchen_event', body.event_id,
        JSON.stringify({ local_ticket_id: body.local_ticket_id, order_operation_id: body.order_operation_id,
          cloud_ticket_ids: ticketIds, from: fromStatus, to: status }),
        p.businessId, p.outletId, body.event_id, ticketIds.length);
    let results;
    try {
      results = await c.env.DB.batch([update, ...inserts, audit]);
    } catch {
      // Concurrent exact retries may collide on the immutable event ledger's
      // unique key. Convert only a fully matching committed ledger into replay.
      const raced = await c.env.DB.prepare(`SELECT cloud_ticket_id,payload_hash
        FROM kds_local_status_reconciliations
        WHERE business_id=? AND outlet_id=? AND event_id=?`)
        .bind(p.businessId, p.outletId, body.event_id)
        .all<{ cloud_ticket_id: string; payload_hash: string }>();
      const exact = raced.results.length === ticketIds.length &&
        raced.results.every((row) => hashes.get(row.cloud_ticket_id) === row.payload_hash);
      if (exact) {
        const replayTickets = await c.env.DB.prepare(`SELECT id,status,updated_at FROM kitchen_tickets
          WHERE business_id=? AND outlet_id=? AND order_id=? AND id IN (${placeholders})
          ORDER BY id`)
          .bind(p.businessId, p.outletId, acceptedOrder.id, ...ticketIds)
          .all<{ id: string; status: string; updated_at: string }>();
        return c.json({ event_id: body.event_id, status, replayed: true, tickets: replayTickets.results });
      }
      return fail(c, 409, 'cloud KDS event raced with another update; refresh and reconcile manually');
    }
    if (Number(results[0]?.meta?.changes ?? 0) !== ticketIds.length ||
        results.slice(1, 1 + ticketIds.length).some((result) => Number(result.meta?.changes ?? 0) !== 1)) {
      const raced = await c.env.DB.prepare(`SELECT cloud_ticket_id,payload_hash
        FROM kds_local_status_reconciliations
        WHERE business_id=? AND outlet_id=? AND event_id=?`)
        .bind(p.businessId, p.outletId, body.event_id)
        .all<{ cloud_ticket_id: string; payload_hash: string }>();
      const exact = raced.results.length === ticketIds.length &&
        raced.results.every((row) => hashes.get(row.cloud_ticket_id) === row.payload_hash);
      if (exact) return c.json({ event_id: body.event_id, status, replayed: true });
      return fail(c, 409, 'cloud KDS state changed concurrently; refresh and reconcile manually');
    }
    const updated = await c.env.DB.prepare(`SELECT id,status,updated_at FROM kitchen_tickets
      WHERE business_id=? AND outlet_id=? AND order_id=? AND id IN (${placeholders})
      ORDER BY id`)
      .bind(p.businessId, p.outletId, acceptedOrder.id, ...ticketIds)
      .all<{ id: string; status: string; updated_at: string }>();
    return c.json({ event_id: body.event_id, status, replayed: false, tickets: updated.results });
  });

}
