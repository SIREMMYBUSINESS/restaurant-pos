type Snapshot = Record<string, unknown>;

function asSnapshot(value: unknown): Snapshot | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Snapshot : null;
}
function valueText(value: unknown, fallback = '—'): string {
  return typeof value === 'string' && value.trim() ? value.trim() : fallback;
}
function orderType(value: unknown): string {
  return valueText(value, 'unknown').replaceAll('_', ' ');
}
function modifiersText(value: unknown): string {
  if (!Array.isArray(value)) return 'none';
  const names = value.map((entry) => {
    if (typeof entry === 'string') return entry;
    const row = asSnapshot(entry);
    return row ? valueText(row.name, '') : '';
  }).filter(Boolean);
  return names.length ? names.join(', ') : 'none';
}
function lineDescription(snapshot: Snapshot | null): string {
  if (!snapshot) return 'item details unavailable';
  const quantity = Number.isSafeInteger(snapshot.quantity) ? Number(snapshot.quantity) : 1;
  const name = valueText(snapshot.item_name, 'Item');
  const modifiers = modifiersText(snapshot.modifiers);
  const notes = valueText(snapshot.notes, '');
  return `${quantity} × ${name}${modifiers !== 'none' ? ' · ' + modifiers : ''}${notes ? ' · Prep: ' + notes : ''}`;
}
function scalarText(value: unknown): string {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'boolean') return value ? 'yes' : 'no';
  return valueText(value);
}
function changed(before: unknown, after: unknown): string {
  return `${scalarText(before)} → ${scalarText(after)}`;
}
function lineChanges(before: Snapshot | null, after: Snapshot | null): string {
  if (!before || !after) return lineDescription(after ?? before);
  const changes: string[] = [];
  if (before.item_name !== after.item_name) changes.push('Item: ' + changed(before.item_name, after.item_name));
  if (before.quantity !== after.quantity) changes.push('Quantity: ' + changed(before.quantity, after.quantity));
  if (modifiersText(before.modifiers) !== modifiersText(after.modifiers))
    changes.push('Modifiers: ' + changed(modifiersText(before.modifiers), modifiersText(after.modifiers)));
  if (before.notes !== after.notes) changes.push('Prep note: ' + changed(before.notes, after.notes));
  if (before.preparation_station !== after.preparation_station)
    changes.push('Station: ' + changed(before.preparation_station, after.preparation_station));
  if (!changes.length) changes.push(lineDescription(after));
  return changes.join(' · ');
}
function orderChanges(before: Snapshot | null, after: Snapshot | null): string {
  if (!before || !after) return 'Order details unavailable';
  const changes: string[] = [];
  if (before.order_type !== after.order_type)
    changes.push('Order type: ' + changed(orderType(before.order_type), orderType(after.order_type)));
  if (before.dining_table_id !== after.dining_table_id)
    changes.push('Table: ' + changed(before.dining_table_id, after.dining_table_id));
  if (before.notes !== after.notes)
    changes.push('Order note: ' + changed(before.notes, after.notes));
  return changes.length ? changes.join(' · ') : 'Order details updated';
}

export type KdsCorrectionPresentation = {
  label: string;
  change: string;
  attribution: string;
  timestamp: string;
};

/** Converts immutable KDS event snapshots into concise kitchen-readable correction text. */
export function presentKdsCorrection(event: Record<string, unknown>): KdsCorrectionPresentation {
  const before = asSnapshot(event.before);
  const after = asSnapshot(event.after);
  const label = valueText(event.label, 'UPDATED');
  const kind = valueText(event.kind, '');
  let change: string;
  if (kind === 'line_added' || label === 'ADDED') change = 'Added: ' + lineDescription(after);
  else if (kind === 'line_removed' || label === 'CANCELLED') change = 'Cancelled: ' + lineDescription(before);
  else if (kind === 'order_details_changed' || label === 'ORDER UPDATED') change = orderChanges(before, after);
  else change = lineChanges(before, after);

  const actor = asSnapshot(event.actor);
  const actorName = actor ? valueText(actor.display_name, 'Staff') : 'Staff';
  const actorRole = actor ? valueText(actor.role, '') : '';
  const rawTime = valueText(event.authorized_at, valueText(event.created_at, ''));
  const parsedTime = rawTime ? new Date(rawTime) : null;
  const timestamp = parsedTime && Number.isFinite(parsedTime.getTime()) ? parsedTime.toLocaleString() : rawTime;
  return {
    label,
    change,
    attribution: actorName + (actorRole ? ' · ' + actorRole : ''),
    timestamp,
  };
}
