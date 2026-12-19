import { Hono, type Context } from 'hono';
import { authenticate, type AuthEnv } from './auth';

type CategoryRow = {
  id: string;
  outlet_id: string | null;
  name: string;
  sort_order: number;
};
type ItemRow = {
  id: string;
  category_id: string;
  sku: string | null;
  name: string;
  description: string | null;
  price_minor: number;
  tax_rate_bps: number;
  tax_name: string;
  tax_rate_override_bps: number | null;
  preparation_station: 'kitchen' | 'bar' | 'other';
  track_stock: number;
};
type ModifierGroupRow = {
  id: string;
  name: string;
  min_select: number;
  max_select: number;
  required: number;
  item_id: string;
};
type ModifierOptionRow = {
  id: string;
  group_id: string;
  name: string;
  price_delta_minor: number;
};

function unauthorized(c: Context<AuthEnv>) {
  return c.json({ error: 'unauthorized' }, 401);
}

export function registerCatalogRoutes(app: Hono<AuthEnv>) {
  const guard = async (c: Context<AuthEnv>, next: () => Promise<void>) => {
    const principal = await authenticate(c);
    if (!principal) return unauthorized(c);
    c.set('principal', principal);
    return next();
  };
  app.use('/catalog', guard);
  app.use('/catalog/*', guard);

  // The outlet is derived exclusively from the authenticated staff session.
  app.get('/catalog', async (c) => {
    const principal = c.get('principal');
    const { businessId, outletId } = principal;
    const db = c.env.DB;

    const [categoryResult, itemResult, groupResult, optionResult] = await Promise.all([
      db.prepare(`SELECT id, outlet_id, name, sort_order
        FROM menu_categories
        WHERE business_id = ? AND active = 1
          AND (outlet_id IS NULL OR outlet_id = ?)
        ORDER BY sort_order ASC, name COLLATE NOCASE ASC, id ASC`)
        .bind(businessId, outletId).all<CategoryRow>(),
      db.prepare(`SELECT i.id, i.category_id, i.sku, i.name, i.description,
          i.price_minor, i.tax_rate_bps, i.tax_name, i.tax_rate_override_bps,
          i.preparation_station, i.track_stock
        FROM menu_items i
        JOIN menu_categories c
          ON c.business_id = i.business_id AND c.id = i.category_id
        WHERE i.business_id = ? AND i.active = 1 AND c.active = 1
          AND (c.outlet_id IS NULL OR c.outlet_id = ?)
        ORDER BY c.sort_order ASC, i.name COLLATE NOCASE ASC, i.id ASC`)
        .bind(businessId, outletId).all<ItemRow>(),
      db.prepare(`SELECT g.id, g.name, g.min_select, g.max_select, g.required,
          img.item_id
        FROM modifier_groups g
        JOIN item_modifier_groups img
          ON img.business_id = g.business_id AND img.modifier_group_id = g.id
        JOIN menu_items i
          ON i.business_id = img.business_id AND i.id = img.item_id
        JOIN menu_categories c
          ON c.business_id = i.business_id AND c.id = i.category_id
        WHERE g.business_id = ? AND i.active = 1 AND c.active = 1
          AND (c.outlet_id IS NULL OR c.outlet_id = ?)
        ORDER BY g.name COLLATE NOCASE ASC, g.id ASC, img.item_id ASC`)
        .bind(businessId, outletId).all<ModifierGroupRow>(),
      db.prepare(`SELECT o.id, o.group_id, o.name, o.price_delta_minor
        FROM modifier_options o
        JOIN modifier_groups g
          ON g.business_id = o.business_id AND g.id = o.group_id
        WHERE o.business_id = ? AND o.active = 1
          AND EXISTS (
            SELECT 1
            FROM item_modifier_groups img
            JOIN menu_items i
              ON i.business_id = img.business_id AND i.id = img.item_id
            JOIN menu_categories c
              ON c.business_id = i.business_id AND c.id = i.category_id
            WHERE img.business_id = o.business_id
              AND img.modifier_group_id = o.group_id
              AND i.active = 1 AND c.active = 1
              AND (c.outlet_id IS NULL OR c.outlet_id = ?)
          )
        ORDER BY o.group_id ASC, o.name COLLATE NOCASE ASC, o.id ASC`)
        .bind(businessId, outletId).all<ModifierOptionRow>(),
    ]);

    const categories = categoryResult.results ?? [];
    const items = itemResult.results ?? [];
    const groupRows = groupResult.results ?? [];
    const options = optionResult.results ?? [];

    const groupsById = new Map<string, {
      id: string; name: string; min_select: number; max_select: number;
      required: boolean; item_ids: string[]; options: ModifierOptionRow[];
    }>();
    for (const row of groupRows) {
      const group = groupsById.get(row.id) ?? {
        id: row.id, name: row.name, min_select: row.min_select,
        max_select: row.max_select, required: row.required === 1,
        item_ids: [], options: [],
      };
      if (!group.item_ids.includes(row.item_id)) group.item_ids.push(row.item_id);
      groupsById.set(row.id, group);
    }
    for (const option of options) {
      const group = groupsById.get(option.group_id);
      if (group) group.options.push(option);
    }

    return c.json({
      outlet_id: outletId,
      categories,
      items,
      modifier_groups: [...groupsById.values()],
    });
  });
}
