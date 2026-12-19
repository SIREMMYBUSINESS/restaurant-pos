import { Hono } from 'hono';
import { MARKET_PACKS } from './markets';

type Bindings = {
  DB: D1Database;
};

const app = new Hono<{ Bindings: Bindings }>();

app.get('/health', (c) => c.json({ status: 'ok', service: 'restaurant-pos-api' }));

// Public, read-only metadata. Business and payment operations remain disabled until
// authenticated tenant/outlet routes are implemented.
app.get('/market-packs', (c) => c.json({ markets: Object.values(MARKET_PACKS) }));
app.get('/market-packs/:countryCode', (c) => {
  const code = c.req.param('countryCode').toUpperCase();
  const pack = MARKET_PACKS[code];
  if (!pack) return c.json({ error: 'market pack not found' }, 404);
  return c.json(pack);
});

app.get('/', (c) =>
  c.json({
    name: 'restaurant-pos-api',
    status: 'scaffold',
    message: 'Restaurant POS API foundation. Authenticated business routes are not enabled yet.',
  }),
);

export default app;
