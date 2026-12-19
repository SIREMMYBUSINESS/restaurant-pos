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
    const tickets = page.map((ticket) => ({
      id: ticket.id, station: ticket.station, status: ticket.status,
      created_at: ticket.created_at, updated_at: ticket.updated_at,
      order: { id: ticket.order_id, number: ticket.order_number, type: ticket.order_type,
        notes: ticket.order_notes, created_at: ticket.order_created_at, table_name: ticket.table_name },
      lines: linesByTicket.get(ticket.id) ?? [],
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
}
