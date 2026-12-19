export type KitchenStatus = 'queued' | 'preparing' | 'ready' | 'served';
export type HubRole = 'owner' | 'manager' | 'cashier' | 'waiter' | 'kitchen';

export type HubScope = { businessId: string; outletId: string };
export type HubIdentity = HubScope & { deviceId: string; role: HubRole };
export type LocalKitchenOrder = {
  orderType: 'dine_in' | 'takeaway' | 'delivery';
  tableName?: string | null;
  notes?: string | null;
  lines: Array<{ itemId: string; name: string; quantity: number; modifiers?: string[]; notes?: string | null; station?: string }>;
};
export type LocalKitchenTicket = {
  localTicketId: string;
  orderOperationId: string;
  scope: HubScope;
  sourceDeviceId: string;
  order: LocalKitchenOrder;
  status: KitchenStatus;
  version: number;
  createdAt: number;
  updatedAt: number;
  cloudOrderId?: string;
  cloudTicketIds?: string[];
};
export type KitchenStatusEvent = {
  eventId: string;
  localTicketId: string;
  expectedVersion: number;
  status: KitchenStatus;
  deviceId: string;
  createdAt: number;
};

export interface LocalKitchenRepository {
  getTicket(scope: HubScope, localTicketId: string): Promise<LocalKitchenTicket | null>;
  insertTicket(ticket: LocalKitchenTicket): Promise<void>;
  updateTicket(ticket: LocalKitchenTicket): Promise<void>;
  getEvent(scope: HubScope, eventId: string): Promise<KitchenStatusEvent | null>;
  applyTransition(scope: HubScope, event: KitchenStatusEvent, updated: LocalKitchenTicket): Promise<{ ticket: LocalKitchenTicket; replayed: boolean }>;
  listTickets(scope: HubScope): Promise<LocalKitchenTicket[]>;
  listEvents(scope: HubScope, localTicketId: string, afterVersion: number): Promise<KitchenStatusEvent[]>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const allowed = (identity: HubIdentity, action: 'publish' | 'prepare' | 'serve') => {
  if (action === 'publish') return ['owner', 'manager', 'cashier', 'waiter'].includes(identity.role);
  if (action === 'prepare') return ['owner', 'manager', 'kitchen'].includes(identity.role);
  return ['owner', 'manager', 'waiter'].includes(identity.role);
};

function assertIdentity(identity: HubIdentity): void {
  for (const value of [identity.businessId, identity.outletId, identity.deviceId]) {
    if (typeof value !== 'string' || value.trim().length === 0 || value.length > 128) {
      throw new TypeError('local hub identity is invalid');
    }
  }
}
function sameScope(a: HubScope, b: HubScope): boolean {
  return a.businessId === b.businessId && a.outletId === b.outletId;
}
function validOrder(order: LocalKitchenOrder): boolean {
  return !!order && ['dine_in', 'takeaway', 'delivery'].includes(order.orderType) &&
    Array.isArray(order.lines) && order.lines.length > 0 && order.lines.length <= 100 &&
    order.lines.every((line) => typeof line.itemId === 'string' && line.itemId.length > 0 &&
      typeof line.name === 'string' && line.name.length > 0 &&
      Number.isSafeInteger(line.quantity) && line.quantity > 0);
}
function nextStatus(current: KitchenStatus, requested: KitchenStatus): boolean {
  return (current === 'queued' && requested === 'preparing') ||
    (current === 'preparing' && requested === 'ready') ||
    (current === 'ready' && requested === 'served');
}

/**
 * Domain service for a restaurant-local hub. Authentication and durable storage
 * are injected by the eventual LAN HTTP adapter; callers cannot supply tenant
 * scope independently of the authenticated device identity.
 */
export class LocalKitchenHubService {
  constructor(private readonly repository: LocalKitchenRepository, private readonly now = Date.now) {}

  async publish(identity: HubIdentity, input: {
    localTicketId: string; orderOperationId: string; order: LocalKitchenOrder;
  }): Promise<{ ticket: LocalKitchenTicket; replayed: boolean }> {
    assertIdentity(identity);
    if (!allowed(identity, 'publish')) throw new Error('role_forbidden');
    if (!UUID.test(input.localTicketId) || !UUID.test(input.orderOperationId) || !validOrder(input.order)) {
      throw new TypeError('local kitchen ticket is invalid');
    }
    const scope = { businessId: identity.businessId, outletId: identity.outletId };
    const existing = await this.repository.getTicket(scope, input.localTicketId);
    if (existing) {
      if (existing.orderOperationId !== input.orderOperationId ||
          JSON.stringify(existing.order) !== JSON.stringify(input.order)) throw new Error('ticket_conflict');
      return { ticket: existing, replayed: true };
    }
    const timestamp = this.now();
    const ticket: LocalKitchenTicket = {
      localTicketId: input.localTicketId, orderOperationId: input.orderOperationId,
      scope, sourceDeviceId: identity.deviceId, order: input.order, status: 'queued',
      version: 1, createdAt: timestamp, updatedAt: timestamp,
    };
    try {
      await this.repository.insertTicket(ticket);
      return { ticket, replayed: false };
    } catch (error) {
      // A second waiter device may publish the same local ticket concurrently.
      // Re-read after the durable unique-key conflict and treat an exact match
      // as the same idempotent operation, not as a failed duplicate.
      const raced = await this.repository.getTicket(scope, input.localTicketId);
      if (raced && raced.orderOperationId === input.orderOperationId &&
          JSON.stringify(raced.order) === JSON.stringify(input.order)) {
        return { ticket: raced, replayed: true };
      }
      throw error;
    }
  }

  async transition(identity: HubIdentity, input: KitchenStatusEvent): Promise<{
    ticket: LocalKitchenTicket; replayed: boolean;
  }> {
    assertIdentity(identity);
    if (!UUID.test(input.eventId) || !UUID.test(input.localTicketId) ||
        !Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 1) {
      throw new TypeError('kitchen status event is invalid');
    }
    const scope = { businessId: identity.businessId, outletId: identity.outletId };
    const previous = await this.repository.getEvent(scope, input.eventId);
    if (previous) {
      if (previous.localTicketId !== input.localTicketId || previous.status !== input.status ||
          previous.expectedVersion !== input.expectedVersion) throw new Error('event_conflict');
      const ticket = await this.repository.getTicket(scope, input.localTicketId);
      if (!ticket) throw new Error('ticket_not_found');
      return { ticket, replayed: true };
    }
    const ticket = await this.repository.getTicket(scope, input.localTicketId);
    if (!ticket) throw new Error('ticket_not_found');
    const action = input.status === 'served' ? 'serve' : 'prepare';
    if (!allowed(identity, action)) throw new Error('role_forbidden');
    if (ticket.version !== input.expectedVersion || !nextStatus(ticket.status, input.status)) {
      throw new Error('stale_or_invalid_transition');
    }
    const event = { ...input, deviceId: identity.deviceId };
    const updated = { ...ticket, status: input.status, version: ticket.version + 1, updatedAt: this.now() };
    return this.repository.applyTransition(scope, event, updated);
  }

  async list(identity: HubIdentity): Promise<LocalKitchenTicket[]> {
    assertIdentity(identity);
    if (!['owner', 'manager', 'waiter', 'kitchen'].includes(identity.role)) throw new Error('role_forbidden');
    return this.repository.listTickets({ businessId: identity.businessId, outletId: identity.outletId });
  }

  async events(identity: HubIdentity, localTicketId: string, afterVersion: number): Promise<KitchenStatusEvent[]> {
    assertIdentity(identity);
    if (!['owner', 'manager', 'waiter', 'kitchen'].includes(identity.role)) throw new Error('role_forbidden');
    if (!UUID.test(localTicketId) || !Number.isSafeInteger(afterVersion) || afterVersion < 0) throw new TypeError('kitchen event cursor is invalid');
    const scope = { businessId: identity.businessId, outletId: identity.outletId };
    if (!await this.repository.getTicket(scope, localTicketId)) throw new Error('ticket_not_found');
    return this.repository.listEvents(scope, localTicketId, afterVersion);
  }

  async reconcile(identity: HubIdentity, input: {
    localTicketId: string; orderOperationId: string; cloudOrderId: string; cloudTicketIds: string[];
  }): Promise<LocalKitchenTicket> {
    assertIdentity(identity);
    if (!['owner', 'manager', 'waiter', 'cashier'].includes(identity.role) ||
        !UUID.test(input.localTicketId) || !UUID.test(input.orderOperationId) ||
        !input.cloudOrderId || input.cloudOrderId.length > 128 ||
        !Array.isArray(input.cloudTicketIds) || input.cloudTicketIds.some((id) => typeof id !== 'string' || !id)) {
      throw new TypeError('cloud reconciliation is invalid');
    }
    const scope = { businessId: identity.businessId, outletId: identity.outletId };
    const ticket = await this.repository.getTicket(scope, input.localTicketId);
    if (!ticket) throw new Error('ticket_not_found');
    if (ticket.orderOperationId !== input.orderOperationId) throw new Error('ticket_conflict');
    if (ticket.cloudOrderId && ticket.cloudOrderId !== input.cloudOrderId) throw new Error('reconciliation_conflict');
    const updated = {
      ...ticket, cloudOrderId: input.cloudOrderId,
      cloudTicketIds: [...new Set(input.cloudTicketIds)], updatedAt: this.now(),
    };
    await this.repository.updateTicket(updated);
    return updated;
  }
}

/** Deterministic adapter for unit tests; production hub must use durable storage. */
export class MemoryLocalKitchenRepository implements LocalKitchenRepository {
  private readonly tickets = new Map<string, LocalKitchenTicket>();
  private readonly events = new Map<string, KitchenStatusEvent>();
  private key(scope: HubScope, id: string) { return `${scope.businessId}/${scope.outletId}/${id}`; }
  async getTicket(scope: HubScope, id: string) {
    const value = this.tickets.get(this.key(scope, id));
    return value ? structuredClone(value) : null;
  }
  async insertTicket(ticket: LocalKitchenTicket) {
    const key = this.key(ticket.scope, ticket.localTicketId);
    if (this.tickets.has(key)) throw new Error('ticket_conflict');
    this.tickets.set(key, structuredClone(ticket));
  }
  async updateTicket(ticket: LocalKitchenTicket) {
    const key = this.key(ticket.scope, ticket.localTicketId);
    if (!this.tickets.has(key)) throw new Error('ticket_not_found');
    this.tickets.set(key, structuredClone(ticket));
  }
  async getEvent(scope: HubScope, id: string) {
    const value = this.events.get(this.key(scope, id));
    return value ? structuredClone(value) : null;
  }
  async applyTransition(scope: HubScope, event: KitchenStatusEvent, updated: LocalKitchenTicket) {
    const eventKey = this.key(scope, event.eventId);
    const ticketKey = this.key(scope, event.localTicketId);
    const previous = this.events.get(eventKey);
    if (previous) {
      if (previous.localTicketId !== event.localTicketId || previous.status !== event.status ||
          previous.expectedVersion !== event.expectedVersion) throw new Error('event_conflict');
      const current = this.tickets.get(ticketKey);
      if (!current) throw new Error('ticket_not_found');
      return { ticket: structuredClone(current), replayed: true };
    }
    const current = this.tickets.get(ticketKey);
    if (!current) throw new Error('ticket_not_found');
    if (current.version !== event.expectedVersion) throw new Error('stale_or_invalid_transition');
    this.events.set(eventKey, structuredClone(event));
    this.tickets.set(ticketKey, structuredClone(updated));
    return { ticket: structuredClone(updated), replayed: false };
  }
  async listTickets(scope: HubScope) {
    return [...this.tickets.values()].filter((ticket) => sameScope(ticket.scope, scope))
      .sort((a, b) => a.createdAt - b.createdAt || a.localTicketId.localeCompare(b.localTicketId))
      .map((ticket) => structuredClone(ticket));
  }
  async listEvents(scope: HubScope, localTicketId: string, afterVersion: number) {
    if (!this.tickets.has(this.key(scope, localTicketId))) return [];
    const prefix = `${scope.businessId}/${scope.outletId}/`;
    return [...this.events.entries()].filter(([key, event]) => key.startsWith(prefix) &&
      event.localTicketId === localTicketId && event.expectedVersion > afterVersion)
      .map(([, event]) => event)
      .sort((a, b) => a.expectedVersion - b.expectedVersion || a.eventId.localeCompare(b.eventId))
      .map((event) => structuredClone(event));
  }
}
