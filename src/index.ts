import { Hono } from 'hono';
import { MARKET_PACKS } from './markets';
import { registerAuthRoutes, type AuthBindings } from './auth';

type Bindings = AuthBindings;
const app = new Hono<{ Bindings: Bindings }>();

app.get('/health', (c) => c.json({ status: 'ok', service: 'restaurant-pos-api' }));

// Public, read-only market metadata.
app.get('/market-packs', (c) => c.json({ markets: Object.values(MARKET_PACKS) }));
app.get('/market-packs/:countryCode', (c) => {
  const code = c.req.param('countryCode').toUpperCase();
  const pack = MARKET_PACKS[code];
  if (!pack) return c.json({ error: 'market pack not found' }, 404);
  return c.json(pack);
});

registerAuthRoutes(app);

app.get('/', (c) => c.json({
  name: 'restaurant-pos-api',
  status: 'scaffold',
  message: 'Staff PIN authentication is available; business and order routes remain gated.',
}));

export default app;
