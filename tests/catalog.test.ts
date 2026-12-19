import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { registerCatalogRoutes } from '../src/catalog';
import type { AuthEnv } from '../src/auth';

type QueryCall = { sql: string; values: unknown[] };
function makeApp(authenticated = true) {
  const calls: QueryCall[] = [];
  const db = {
    prepare(sql: string) {
      return {
        bind(...values: unknown[]) {
          calls.push({ sql, values });
          return {
            async first() {
              if (!authenticated) return null;
              return {
                session_id: 'session-1', business_id: 'business-1',
                staff_user_id: 'staff-1', outlet_id: 'outlet-1',
                device_id: null, role: 'manager', display_name: 'Manager',
              };
            },
            async run() { return { success: true, meta: { changes: 1 } }; },
            async all() {
              if (sql.includes('FROM menu_categories')) return { results: [
                { id: 'category-1', outlet_id: null, name: 'Food', sort_order: 1 },
              ] };
              if (sql.includes('FROM menu_items i')) return { results: [
                { id: 'item-1', category_id: 'category-1', sku: 'SOUP',
                  name: 'Soup', description: null, price_minor: 1250,
                  tax_rate_bps: 1500, tax_name: 'VAT', tax_rate_override_bps: null,
                  preparation_station: 'kitchen', track_stock: 0 },
              ] };
              if (sql.includes('FROM modifier_groups g')) return { results: [
                { id: 'group-1', name: 'Extras', min_select: 0, max_select: 2,
                  required: 0, item_id: 'item-1' },
              ] };
              if (sql.includes('FROM modifier_options o')) return { results: [
                { id: 'option-1', group_id: 'group-1', name: 'Cheese', price_delta_minor: 100 },
              ] };
              return { results: [] };
            },
          };
        },
      };
    },
  };
  const app = new Hono<AuthEnv>();
  app.use('*', async (c, next) => { c.env.DB = db as unknown as D1Database; await next(); });
  registerCatalogRoutes(app);
  return { app, calls };
}

describe('outlet-scoped catalog API', () => {
  it('rejects requests without a valid staff session', async () => {
    const { app } = makeApp(false);
    const response = await app.request('/catalog');
    assert.equal(response.status, 401);
  });

  it('returns active catalog data and derives business/outlet scope from the session', async () => {
    const { app, calls } = makeApp(true);
    const response = await app.request('/catalog', {
      headers: { Authorization: `Bearer ${'a'.repeat(64)}` },
    });
    assert.equal(response.status, 200);
    const body = await response.json() as {
      outlet_id: string; categories: Array<{ id: string }>;
      items: Array<{ id: string; price_minor: number }>;
      modifier_groups: Array<{ id: string; item_ids: string[]; options: Array<{ id: string }> }>;
    };
    assert.equal(body.outlet_id, 'outlet-1');
    assert.equal(body.categories[0]?.id, 'category-1');
    assert.equal(body.items[0]?.price_minor, 1250);
    assert.deepEqual(body.modifier_groups[0]?.item_ids, ['item-1']);
    assert.equal(body.modifier_groups[0]?.options[0]?.id, 'option-1');

    const catalogQueries = calls.filter((call) =>
      call.sql.includes('menu_categories') || call.sql.includes('menu_items') ||
      call.sql.includes('modifier_groups') || call.sql.includes('modifier_options'));
    assert.equal(catalogQueries.length, 4);
    for (const call of catalogQueries) {
      assert.equal(call.values[0], 'business-1');
      assert.equal(call.values[1], 'outlet-1');
    }
  });
});
