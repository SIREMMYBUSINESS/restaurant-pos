import assert from 'node:assert/strict';
import testCase from 'node:test';
import { groupKitchenAmendmentEvents } from '../src/kds';

testCase('KDS amendment projection separates order-level and ticket-level corrections', () => {
  const grouped = groupKitchenAmendmentEvents([
    {
      id: 'event-order', order_id: 'order-1', amendment_row_id: 'amendment-1',
      event_index: 0, ticket_id: null, order_line_id: null,
      event_kind: 'order_details_changed',
      before_snapshot_json: JSON.stringify({ table: 'A1' }),
      after_snapshot_json: JSON.stringify({ table: 'A2' }), created_at: '2026-12-20T10:00:00.000Z',
    },
    {
      id: 'event-line', order_id: 'order-1', amendment_row_id: 'amendment-1',
      event_index: 1, ticket_id: 'ticket-kitchen', order_line_id: 'line-1',
      event_kind: 'quantity_changed',
      before_snapshot_json: JSON.stringify({ quantity: 1 }),
      after_snapshot_json: JSON.stringify({ quantity: 2 }), created_at: '2026-12-20T10:00:01.000Z',
    },
  ]);
  assert.equal(grouped.orderCorrections.get('order-1')?.length, 1);
  assert.equal(grouped.ticketCorrections.get('ticket-kitchen')?.length, 1);
  assert.deepEqual(grouped.orderCorrections.get('order-1')?.[0].before, { table: 'A1' });
  assert.deepEqual(grouped.ticketCorrections.get('ticket-kitchen')?.[0].after, { quantity: 2 });
  assert.equal(grouped.ticketCorrections.has('another-ticket'), false);
});

testCase('KDS amendment projection preserves null snapshots for add/remove events', () => {
  const grouped = groupKitchenAmendmentEvents([
    {
      id: 'event-add', order_id: 'order-2', amendment_row_id: 'amendment-2',
      event_index: 0, ticket_id: 'ticket-bar', order_line_id: 'line-new',
      event_kind: 'line_added', before_snapshot_json: null,
      after_snapshot_json: JSON.stringify({ item_name: 'Tea', quantity: 1 }),
      created_at: '2026-12-20T11:00:00.000Z',
    },
  ]);
  const event = grouped.ticketCorrections.get('ticket-bar')?.[0];
  assert.equal(event?.before, null);
  assert.deepEqual(event?.after, { item_name: 'Tea', quantity: 1 });
});


testCase('KDS correction projection includes explicit display labels and responsible staff metadata', () => {
  const grouped = groupKitchenAmendmentEvents([{
    id: 'event-cancel', order_id: 'order-3', amendment_row_id: 'amendment-3',
    event_index: 0, ticket_id: 'ticket-kitchen', order_line_id: 'line-3',
    event_kind: 'line_removed', before_snapshot_json: JSON.stringify({ item_name: 'Soup', quantity: 1 }),
    after_snapshot_json: null, created_at: '2026-12-20T12:00:00.000Z',
    actor_user_id: 'manager-1', actor_display_name: 'Floor Manager', actor_role: 'manager',
    authorized_at: '2026-12-20T11:59:59.000Z',
  }]);
  const event = grouped.ticketCorrections.get('ticket-kitchen')?.[0];
  assert.equal(event?.label, 'CANCELLED');
  assert.deepEqual(event?.actor, { user_id: 'manager-1', display_name: 'Floor Manager', role: 'manager' });
  assert.equal(event?.authorized_at, '2026-12-20T11:59:59.000Z');
});
