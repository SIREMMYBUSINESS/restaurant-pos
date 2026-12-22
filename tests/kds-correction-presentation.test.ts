import test from 'node:test';
import assert from 'node:assert/strict';
import { presentKdsCorrection } from '../client/kds-correction-presentation';

test('added and cancelled lines render readable item summaries instead of JSON', () => {
  const added = presentKdsCorrection({
    label: 'ADDED', kind: 'line_added', before: null,
    after: { item_name: 'Jollof Rice', quantity: 2, modifiers: [{ name: 'Extra chicken' }], notes: 'No pepper' },
    actor: { display_name: 'Aminata', role: 'manager' }, authorized_at: 'not-a-date',
  });
  assert.equal(added.label, 'ADDED');
  assert.equal(added.change, 'Added: 2 × Jollof Rice · Extra chicken · Prep: No pepper');
  assert.equal(added.attribution, 'Aminata · manager');
  assert.equal(added.timestamp, 'not-a-date');

  const cancelled = presentKdsCorrection({
    label: 'CANCELLED', kind: 'line_removed',
    before: { item_name: 'Chicken Yassa', quantity: 1, modifiers: [], notes: null },
    after: null, actor: null, created_at: '2026-12-22T18:00:00.000Z',
  });
  assert.equal(cancelled.change, 'Cancelled: 1 × Chicken Yassa');
  assert.equal(cancelled.attribution, 'Staff');
  assert.notEqual(cancelled.timestamp, '');
});

test('edited line displays only the changed quantity, modifiers and prep note', () => {
  const result = presentKdsCorrection({
    label: 'EDITED / CORRECTED', kind: 'quantity_changed',
    before: { item_name: 'Jollof Rice', quantity: 2, modifiers: [{ name: 'Mild' }], notes: 'No onions' },
    after: { item_name: 'Jollof Rice', quantity: 3, modifiers: [{ name: 'Hot' }], notes: 'Extra sauce' },
    actor: { display_name: 'Emmanuel', role: 'manager' },
  });
  assert.equal(result.change, 'Quantity: 2 → 3 · Modifiers: Mild → Hot · Prep note: No onions → Extra sauce');
  assert.equal(result.attribution, 'Emmanuel · manager');
});

test('order-level correction describes order type, table and note changes', () => {
  const result = presentKdsCorrection({
    label: 'ORDER UPDATED', kind: 'order_details_changed',
    before: { order_type: 'takeaway', dining_table_id: null, notes: null },
    after: { order_type: 'dine_in', dining_table_id: 'T4', notes: 'Birthday table' },
    actor: { display_name: 'Manager' }, created_at: 'bad timestamp',
  });
  assert.equal(result.change, 'Order type: takeaway → dine in · Table: — → T4 · Order note: — → Birthday table');
  assert.equal(result.timestamp, 'bad timestamp');
});

test('malformed or missing snapshots fail safely without exposing serialized objects', () => {
  const result = presentKdsCorrection({ label: 'EDITED / CORRECTED', before: '{bad', after: null });
  assert.equal(result.change, 'item details unavailable');
  assert.equal(result.attribution, 'Staff');
});
