import test from 'node:test';
import assert from 'node:assert/strict';
import { WaiterOrderCart, authorizeOrderCorrection, type CorrectionAuthorizer, type ModifierGroup } from '../client/order-entry';
const item = { id: 'burger', name: 'Burger', price_minor: 1250, preparation_station: 'kitchen' };
const groups: ModifierGroup[] = [{ id: 'size', name: 'Size', min_select: 1, max_select: 1, required: true, item_ids: ['burger'],
  options: [{ id: 'regular', group_id: 'size', name: 'Regular', price_delta_minor: 0 },
    { id: 'large', group_id: 'size', name: 'Large', price_delta_minor: 300 }] }];
test('cart validates required modifiers and computes exact minor-unit totals', () => {
  const cart = new WaiterOrderCart();
  assert.throws(() => cart.addItem(item, groups), /modifier selection/);
  const line = cart.addItem(item, groups, ['large']);
  assert.equal(cart.totals().subtotal_minor, 1550);
  cart.setQuantity(line.line_id, 2);
  assert.equal(cart.totals().subtotal_minor, 3100);
});
test('cart supports quantity, removal and table/order details', () => {
  const cart = new WaiterOrderCart(), line = cart.addItem(item);
  cart.setQuantity(line.line_id, 3); assert.equal(cart.totals().subtotal_minor, 3750);
  cart.setOrderDetails({ order_type: 'dine_in', dining_table_id: 'table-4' });
  assert.equal(cart.snapshot().dining_table_id, 'table-4');
  cart.removeLine(line.line_id); assert.equal(cart.totals().subtotal_minor, 0);
});
test('offline owner/manager PIN authorization yields pending amendment, not cloud acceptance', async () => {
  const authorizer: CorrectionAuthorizer = { async authorize() { return {
    actor: { staff_user_id: 'manager-1', role: 'manager' }, verified_offline: true,
    authorized_at: '2026-12-20T12:00:00.000Z' }; } };
  const amendment = await authorizeOrderCorrection({ orderId: 'order-1', expectedRevision: 2,
    replacement: new WaiterOrderCart().snapshot(), reason: 'Correct table', authorizer });
  assert.equal(amendment.authorization_mode, 'offline');
  assert.equal(amendment.reason, 'Correct table');
  assert.equal(amendment.sync_state, 'pending_sync');
  assert.equal(amendment.authorized_role, 'manager');
});
test('waiter cannot authorize a saved-order correction', async () => {
  const authorizer: CorrectionAuthorizer = { async authorize() { return {
    actor: { staff_user_id: 'waiter-1', role: 'waiter' }, verified_offline: true,
    authorized_at: '2026-12-20T12:00:00.000Z' }; } };
  await assert.rejects(authorizeOrderCorrection({ orderId: 'order-1', expectedRevision: 1,
    replacement: new WaiterOrderCart().snapshot(), reason: 'Change quantity', authorizer }),
    /owner_or_manager_authorization_required/);
});

test('saved-order cart edits modifiers while enforcing required group cardinality', () => {
  const cart = new WaiterOrderCart();
  const line = cart.addItem(item, groups, ['regular']);
  cart.setLineModifiers(line.line_id, groups, ['large']);
  assert.equal(cart.snapshot().lines[0].modifiers[0].id, 'large');
  assert.throws(() => cart.setLineModifiers(line.line_id, groups, []), /modifier selection/);
});

test('same item with different modifier selections stays on separate cart lines', () => {
  const cart = new WaiterOrderCart();
  const regular = cart.addItem(item, groups, ['regular']);
  const large = cart.addItem(item, groups, ['large']);
  assert.notEqual(regular.line_id, large.line_id);
  assert.equal(cart.snapshot().lines.length, 2);
  assert.equal(cart.snapshot().lines[0].quantity, 1);
  assert.equal(cart.snapshot().lines[1].quantity, 1);
  assert.equal(cart.totals().subtotal_minor, 2800);
});
test('same item with the same modifier selection consolidates quantity on one line', () => {
  const cart = new WaiterOrderCart();
  const first = cart.addItem(item, groups, ['large']);
  const second = cart.addItem(item, groups, ['large']);
  assert.equal(first.line_id, second.line_id);
  assert.equal(cart.snapshot().lines.length, 1);
  assert.equal(cart.snapshot().lines[0].quantity, 2);
  assert.equal(cart.totals().subtotal_minor, 3100);
});
