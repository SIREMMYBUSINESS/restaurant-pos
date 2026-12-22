export type OrderType = 'dine_in' | 'takeaway' | 'delivery';
export type CatalogItem = { id: string; name: string; price_minor: number; preparation_station: string };
export type ModifierOption = { id: string; group_id: string; name: string; price_delta_minor: number };
export type ModifierGroup = {
  id: string; name: string; min_select: number; max_select: number; required: boolean;
  item_ids: string[]; options: ModifierOption[];
};
export type CartLine = {
  line_id: string; item_id: string; item_name: string; quantity: number;
  unit_price_minor: number; modifiers: ModifierOption[]; notes: string | null;
};
export type OrderDraft = {
  order_type: OrderType; dining_table_id: string | null; notes: string | null; lines: CartLine[];
};
export type CartTotals = { subtotal_minor: number; line_count: number; item_quantity: number };

export class WaiterOrderCart {
  private draft: OrderDraft;
  constructor(initial: Partial<OrderDraft> = {}) {
    this.draft = {
      order_type: initial.order_type ?? 'takeaway', dining_table_id: initial.dining_table_id ?? null,
      notes: initial.notes ?? null, lines: (initial.lines ?? []).map((line) => structuredClone(line)),
    };
    this.validateDraft(this.draft);
  }
  snapshot(): OrderDraft { return structuredClone(this.draft); }
  addItem(item: CatalogItem, groups: ModifierGroup[] = [], selectedOptionIds: string[] = []): CartLine {
    if (!item.id || !Number.isSafeInteger(item.price_minor) || item.price_minor < 0) throw new TypeError('catalog item is invalid');
    const selected = this.validateModifiers(item.id, groups, selectedOptionIds);
    const selectionKey = (options: ModifierOption[]) => JSON.stringify(
      options.map((option) => [option.group_id, option.id] as const)
        .sort(([groupA, idA], [groupB, idB]) => groupA.localeCompare(groupB) || idA.localeCompare(idB)),
    );
    const selectedKey = selectionKey(selected);
    const existing = this.draft.lines.find((line) => line.item_id === item.id &&
      selectionKey(line.modifiers) === selectedKey && line.notes === null);
    if (existing) { existing.quantity += 1; return structuredClone(existing); }
    const line: CartLine = { line_id: crypto.randomUUID(), item_id: item.id, item_name: item.name,
      quantity: 1, unit_price_minor: item.price_minor, modifiers: selected, notes: null };
    this.draft.lines.push(line); return structuredClone(line);
  }
  setQuantity(lineId: string, quantity: number): void {
    if (!Number.isSafeInteger(quantity) || quantity < 0 || quantity > 999) throw new RangeError('quantity must be between 0 and 999');
    const index = this.requireLine(lineId); if (quantity === 0) this.draft.lines.splice(index, 1);
    else this.draft.lines[index].quantity = quantity;
  }
  removeLine(lineId: string): void { this.draft.lines.splice(this.requireLine(lineId), 1); }
  setLineModifiers(lineId: string, groups: ModifierGroup[], selectedOptionIds: string[]): void {
    this.draft.lines[this.requireLine(lineId)].modifiers = this.validateModifiers(this.draft.lines[this.requireLine(lineId)].item_id, groups, selectedOptionIds);
  }
  setLineNotes(lineId: string, notes: string | null): void { this.draft.lines[this.requireLine(lineId)].notes = notes?.slice(0, 500) ?? null; }
  setOrderDetails(details: Partial<Pick<OrderDraft, 'order_type' | 'dining_table_id' | 'notes'>>): void {
    const next = { ...this.draft, ...details }; this.validateDraft(next); this.draft = next;
  }
  totals(): CartTotals {
    let subtotal = 0, quantity = 0;
    for (const line of this.draft.lines) {
      const unit = line.unit_price_minor + line.modifiers.reduce((sum, option) => sum + option.price_delta_minor, 0);
      const total = unit * line.quantity;
      if (!Number.isSafeInteger(total) || !Number.isSafeInteger(subtotal + total)) throw new RangeError('cart total exceeds supported minor-unit range');
      subtotal += total; quantity += line.quantity;
    }
    return { subtotal_minor: subtotal, line_count: this.draft.lines.length, item_quantity: quantity };
  }
  private requireLine(id: string): number {
    const index = this.draft.lines.findIndex((line) => line.line_id === id);
    if (index < 0) throw new Error('cart line not found'); return index;
  }
  private validateModifiers(itemId: string, groups: ModifierGroup[], ids: string[]): ModifierOption[] {
    if (new Set(ids).size !== ids.length) throw new TypeError('duplicate modifier selection');
    const selected: ModifierOption[] = [];
    for (const group of groups.filter((g) => g.item_ids.includes(itemId))) {
      const options = group.options.filter((o) => o.group_id === group.id && ids.includes(o.id));
      if (options.length < group.min_select || options.length > group.max_select || (group.required && !options.length))
        throw new Error('modifier selection does not satisfy ' + group.name);
      selected.push(...options);
    }
    if (selected.length !== ids.length) throw new Error('modifier option is not valid for this menu item');
    return selected.sort((a, b) => a.id.localeCompare(b.id));
  }
  private validateDraft(draft: OrderDraft): void {
    if (!['dine_in', 'takeaway', 'delivery'].includes(draft.order_type)) throw new TypeError('order type is invalid');
    if (draft.order_type === 'dine_in' && draft.lines.length && !draft.dining_table_id?.trim()) throw new Error('select a table before saving a dine-in order');
    if (draft.order_type !== 'dine_in' && draft.dining_table_id) throw new Error('table assignment is only valid for dine-in orders');
    if (draft.lines.length > 100) throw new RangeError('an order may contain at most 100 cart lines');
  }
}
export type CorrectionActor = { staff_user_id: string; role: 'owner' | 'manager' | 'cashier' | 'waiter' | 'kitchen' };
export type CorrectionAuthorization = { actor: CorrectionActor; verified_offline: boolean; authorized_at: string };
export interface CorrectionAuthorizer {
  /** Must verify the existing 6–12 digit PIN. Offline implementations must use paired-device secure storage. */
  authorize(input: { reason: string; order_id: string }): Promise<CorrectionAuthorization>;
}
export type OrderCorrection = {
  amendment_id: string; order_id: string; expected_revision: number; correction_type: 'replace_order';
  replacement: OrderDraft; authorized_by: string; authorized_role: 'owner' | 'manager';
  authorized_at: string; reason: string; authorization_mode: 'online' | 'offline'; sync_state: 'pending_sync';
};
/** Produces a pending amendment only; it never mutates the accepted cloud order. */
export async function authorizeOrderCorrection(input: {
  orderId: string; expectedRevision: number; replacement: OrderDraft; reason: string; authorizer: CorrectionAuthorizer;
}): Promise<OrderCorrection> {
  if (!input.orderId || !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1)
    throw new TypeError('order ID and positive expected revision are required');
  const auth = await input.authorizer.authorize({ reason: input.reason.slice(0, 500), order_id: input.orderId });
  const authorizedRole = auth.actor.role;
  if (!auth.actor.staff_user_id || (authorizedRole !== 'owner' && authorizedRole !== 'manager'))
    throw new Error('owner_or_manager_authorization_required');
  if (!Number.isFinite(Date.parse(auth.authorized_at))) throw new Error('authorization_timestamp_invalid');
  return {
    amendment_id: crypto.randomUUID(), order_id: input.orderId, expected_revision: input.expectedRevision,
    correction_type: 'replace_order', replacement: structuredClone(input.replacement),
    authorized_by: auth.actor.staff_user_id, authorized_role: authorizedRole,
    authorized_at: auth.authorized_at, reason: input.reason.trim().slice(0, 500), authorization_mode: auth.verified_offline ? 'offline' : 'online',
    sync_state: 'pending_sync',
  };
}
