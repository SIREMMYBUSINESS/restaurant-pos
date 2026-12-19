import { DatabaseSync } from 'node:sqlite';
import type {
  HubScope, KitchenStatusEvent, LocalKitchenRepository, LocalKitchenTicket,
} from '../src/local-kitchen-hub';

type TicketRow = {
  ticket_json: string;
};
type EventRow = {
  event_id: string;
  local_ticket_id: string;
  expected_version: number;
  status: KitchenStatusEvent['status'];
  device_id: string;
  created_at: number;
};

function parseTicket(row: TicketRow | undefined): LocalKitchenTicket | null {
  return row ? JSON.parse(row.ticket_json) as LocalKitchenTicket : null;
}
function parseEvent(row: EventRow | undefined): KitchenStatusEvent | null {
  return row ? {
    eventId: row.event_id,
    localTicketId: row.local_ticket_id,
    expectedVersion: row.expected_version,
    status: row.status,
    deviceId: row.device_id,
    createdAt: row.created_at,
  } : null;
}

/**
 * Durable repository for the standalone Node local-hub runtime.
 *
 * Every status transition is committed with its immutable event inside one
 * BEGIN IMMEDIATE transaction. WAL + FULL synchronous mode make committed
 * tickets survive process restarts and serialize competing kitchen writers.
 */
export class SqliteLocalKitchenRepository implements LocalKitchenRepository {
  private readonly db: DatabaseSync;

  constructor(readonly filename: string) {
    this.db = new DatabaseSync(filename);
    this.db.exec(`
      PRAGMA foreign_keys = ON;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS local_kitchen_tickets (
        business_id TEXT NOT NULL,
        outlet_id TEXT NOT NULL,
        local_ticket_id TEXT NOT NULL,
        order_operation_id TEXT NOT NULL,
        ticket_json TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('queued','preparing','ready','served')),
        version INTEGER NOT NULL CHECK (version >= 1),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        cloud_order_id TEXT,
        PRIMARY KEY (business_id, outlet_id, local_ticket_id),
        UNIQUE (business_id, outlet_id, order_operation_id)
      );

      CREATE INDEX IF NOT EXISTS local_kitchen_tickets_queue
        ON local_kitchen_tickets (business_id, outlet_id, created_at, local_ticket_id);

      CREATE TABLE IF NOT EXISTS local_kitchen_events (
        business_id TEXT NOT NULL,
        outlet_id TEXT NOT NULL,
        event_id TEXT NOT NULL,
        local_ticket_id TEXT NOT NULL,
        expected_version INTEGER NOT NULL CHECK (expected_version >= 1),
        status TEXT NOT NULL CHECK (status IN ('preparing','ready','served')),
        device_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (business_id, outlet_id, event_id),
        FOREIGN KEY (business_id, outlet_id, local_ticket_id)
          REFERENCES local_kitchen_tickets (business_id, outlet_id, local_ticket_id)
      );
    `);
  }

  close(): void {
    this.db.close();
  }

  private transaction<T>(work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* preserve original failure */ }
      throw error;
    }
  }

  async getTicket(scope: HubScope, localTicketId: string): Promise<LocalKitchenTicket | null> {
    const row = this.db.prepare(`
      SELECT ticket_json FROM local_kitchen_tickets
      WHERE business_id=? AND outlet_id=? AND local_ticket_id=?
    `).get(scope.businessId, scope.outletId, localTicketId) as TicketRow | undefined;
    return parseTicket(row);
  }

  async insertTicket(ticket: LocalKitchenTicket): Promise<void> {
    this.db.prepare(`
      INSERT INTO local_kitchen_tickets
        (business_id,outlet_id,local_ticket_id,order_operation_id,ticket_json,status,version,created_at,updated_at,cloud_order_id)
      VALUES (?,?,?,?,?,?,?,?,?,?)
    `).run(
      ticket.scope.businessId, ticket.scope.outletId, ticket.localTicketId,
      ticket.orderOperationId, JSON.stringify(ticket), ticket.status, ticket.version,
      ticket.createdAt, ticket.updatedAt, ticket.cloudOrderId ?? null,
    );
  }

  async updateTicket(ticket: LocalKitchenTicket): Promise<void> {
    this.transaction(() => {
      const current = this.db.prepare(`
        SELECT ticket_json FROM local_kitchen_tickets
        WHERE business_id=? AND outlet_id=? AND local_ticket_id=?
      `).get(ticket.scope.businessId, ticket.scope.outletId, ticket.localTicketId) as TicketRow | undefined;
      const previous = parseTicket(current);
      if (!previous) throw new Error('ticket_not_found');
      if (previous.orderOperationId !== ticket.orderOperationId) throw new Error('ticket_conflict');
      if (previous.cloudOrderId && previous.cloudOrderId !== ticket.cloudOrderId) {
        throw new Error('reconciliation_conflict');
      }
      const persisted: LocalKitchenTicket = {
        ...previous,
        cloudOrderId: ticket.cloudOrderId,
        cloudTicketIds: ticket.cloudTicketIds ? [...ticket.cloudTicketIds] : previous.cloudTicketIds,
        updatedAt: ticket.updatedAt,
      };
      this.db.prepare(`
        UPDATE local_kitchen_tickets
        SET ticket_json=?, cloud_order_id=?, updated_at=?
        WHERE business_id=? AND outlet_id=? AND local_ticket_id=?
      `).run(
        JSON.stringify(persisted), persisted.cloudOrderId ?? null, persisted.updatedAt,
        ticket.scope.businessId, ticket.scope.outletId, ticket.localTicketId,
      );
    });
  }

  async getEvent(scope: HubScope, eventId: string): Promise<KitchenStatusEvent | null> {
    const row = this.db.prepare(`
      SELECT event_id,local_ticket_id,expected_version,status,device_id,created_at
      FROM local_kitchen_events WHERE business_id=? AND outlet_id=? AND event_id=?
    `).get(scope.businessId, scope.outletId, eventId) as EventRow | undefined;
    return parseEvent(row);
  }

  async applyTransition(
    scope: HubScope,
    event: KitchenStatusEvent,
    updated: LocalKitchenTicket,
  ): Promise<{ ticket: LocalKitchenTicket; replayed: boolean }> {
    return this.transaction(() => {
      const eventRow = this.db.prepare(`
        SELECT event_id,local_ticket_id,expected_version,status,device_id,created_at
        FROM local_kitchen_events WHERE business_id=? AND outlet_id=? AND event_id=?
      `).get(scope.businessId, scope.outletId, event.eventId) as EventRow | undefined;
      const previousEvent = parseEvent(eventRow);
      if (previousEvent) {
        if (previousEvent.localTicketId !== event.localTicketId ||
            previousEvent.status !== event.status ||
            previousEvent.expectedVersion !== event.expectedVersion) throw new Error('event_conflict');
        const replay = this.db.prepare(`
          SELECT ticket_json FROM local_kitchen_tickets
          WHERE business_id=? AND outlet_id=? AND local_ticket_id=?
        `).get(scope.businessId, scope.outletId, event.localTicketId) as TicketRow | undefined;
        const ticket = parseTicket(replay);
        if (!ticket) throw new Error('ticket_not_found');
        return { ticket, replayed: true };
      }

      const currentRow = this.db.prepare(`
        SELECT ticket_json FROM local_kitchen_tickets
        WHERE business_id=? AND outlet_id=? AND local_ticket_id=?
      `).get(scope.businessId, scope.outletId, event.localTicketId) as TicketRow | undefined;
      const current = parseTicket(currentRow);
      if (!current) throw new Error('ticket_not_found');
      if (current.version !== event.expectedVersion) throw new Error('stale_or_invalid_transition');

      this.db.prepare(`
        INSERT INTO local_kitchen_events
          (business_id,outlet_id,event_id,local_ticket_id,expected_version,status,device_id,created_at)
        VALUES (?,?,?,?,?,?,?,?)
      `).run(
        scope.businessId, scope.outletId, event.eventId, event.localTicketId,
        event.expectedVersion, event.status, event.deviceId, event.createdAt,
      );
      const result = this.db.prepare(`
        UPDATE local_kitchen_tickets
        SET ticket_json=?, status=?, version=?, updated_at=?
        WHERE business_id=? AND outlet_id=? AND local_ticket_id=? AND version=?
      `).run(
        JSON.stringify(updated), updated.status, updated.version, updated.updatedAt,
        scope.businessId, scope.outletId, event.localTicketId, event.expectedVersion,
      );
      if (Number(result.changes) !== 1) throw new Error('stale_or_invalid_transition');
      return { ticket: updated, replayed: false };
    });
  }

  async listEvents(scope: HubScope, localTicketId: string, afterVersion: number): Promise<KitchenStatusEvent[]> {
    const rows = this.db.prepare(`SELECT event_id,local_ticket_id,expected_version,status,device_id,created_at
      FROM local_kitchen_events WHERE business_id=? AND outlet_id=? AND local_ticket_id=? AND expected_version>?
      ORDER BY expected_version ASC,event_id ASC`).all(scope.businessId, scope.outletId, localTicketId, afterVersion) as EventRow[];
    return rows.map((row) => parseEvent(row)!);
  }

  async listTickets(scope: HubScope): Promise<LocalKitchenTicket[]> {
    const rows = this.db.prepare(`
      SELECT ticket_json FROM local_kitchen_tickets
      WHERE business_id=? AND outlet_id=?
      ORDER BY created_at ASC, local_ticket_id ASC
    `).all(scope.businessId, scope.outletId) as TicketRow[];
    return rows.map((row) => JSON.parse(row.ticket_json) as LocalKitchenTicket);
  }
}
