import { Hono } from 'hono';

type Bindings = {
  DB: D1Database;
};

const app = new Hono<{ Bindings: Bindings }>();

app.get('/health', (c) => c.json({ status: 'ok', service: 'restaurant-pos-api' }));

app.get('/', (c) =>
  c.json({
    name: 'restaurant-pos-api',
    status: 'scaffold',
    message: 'Restaurant POS API foundation. Authenticated business routes are not enabled yet.',
  }),
);

export default app;
