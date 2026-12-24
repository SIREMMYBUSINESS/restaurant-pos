import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { filterMenuItems } from '../client/menu-filter';

const items = [
  { id: '1', category_id: 'food', name: 'Chicken Yassa', description: 'Rice and onion sauce', sku: 'CH-YAS' },
  { id: '2', category_id: 'food', name: 'Benachin', description: 'Jollof rice', sku: 'BEN' },
  { id: '3', category_id: 'drinks', name: 'Bissap', description: 'Hibiscus drink', sku: 'DR-BIS' },
];

describe('waiter menu filtering', () => {
  it('returns all catalog items when no category or search is selected', () => {
    assert.deepEqual(filterMenuItems(items, null, ''), items);
  });

  it('filters by category without changing catalog order', () => {
    assert.deepEqual(filterMenuItems(items, 'food', '').map((item) => item.id), ['1', '2']);
  });

  it('searches item names, descriptions and SKUs case-insensitively', () => {
    assert.equal(filterMenuItems(items, null, 'YASSA')[0]?.id, '1');
    assert.equal(filterMenuItems(items, null, 'hibiscus')[0]?.id, '3');
    assert.equal(filterMenuItems(items, null, 'dr-bis')[0]?.id, '3');
  });

  it('combines category and search filters and returns no unrelated items', () => {
    assert.deepEqual(filterMenuItems(items, 'food', 'hibiscus'), []);
    assert.deepEqual(filterMenuItems(items, 'food', 'rice').map((item) => item.id), ['1', '2']);
  });

  it('trims whitespace around search text', () => {
    assert.equal(filterMenuItems(items, null, '  benachin  ')[0]?.id, '2');
  });
});
