import { Hono } from 'hono';
import { MARKET_PACKS } from './markets';
import { registerAuthRoutes, type AuthEnv } from './auth';
import { registerCatalogRoutes } from './catalog';
import { registerOrderRoutes } from './orders';
import { registerOrderAmendmentRoutes } from './order-amendments';
import { registerOrderAmendmentProposalRoutes } from './order-amendment-proposals';
import { registerKdsRoutes } from './kds';

const app = new Hono<AuthEnv>();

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
registerCatalogRoutes(app);
registerOrderRoutes(app);
registerOrderAmendmentRoutes(app);
registerOrderAmendmentProposalRoutes(app);
registerKdsRoutes(app);

app.get('/', (c) => c.json({
  name: 'restaurant-pos-api',
  status: 'scaffold',
  message: 'Staff PIN authentication is available; business and order routes remain gated.',
}));

export default app;
