import { Hono, type Context } from 'hono';

export type AuthBindings = { DB: D1Database };
export type AuthPrincipal = {
  businessId: string;
  staffUserId: string;
  outletId: string;
  sessionId: string;
  deviceId: string | null;
  role: 'owner' | 'manager' | 'cashier' | 'waiter' | 'kitchen';
  displayName: string;
};
export type AuthEnv = { Bindings: AuthBindings; Variables: { principal: AuthPrincipal } };

const PIN_ITERATIONS = 600_000;
const MAX_FAILURES = 5;
const LOCK_MINUTES = 15;
const SESSION_HOURS = 12;
const GENERIC_LOGIN_ERROR = { error: 'invalid credentials or outlet access' };

function hex(bytes: Uint8Array): string {
  return [...bytes].map((v) => v.toString(16).padStart(2, '0')).join('');
}
function fromHex(value: string): Uint8Array {
  if (!/^(?:[0-9a-f]{2})+$/i.test(value)) throw new Error('invalid hash encoding');
  return Uint8Array.from(value.match(/.{2}/g)!, (v) => Number.parseInt(v, 16));
}
async function digest(value: string): Promise<string> {
  return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))));
}
function randomToken(bytes = 32): string {
  const value = new Uint8Array(bytes);
  crypto.getRandomValues(value);
  return hex(value);
}
export async function hashStaffPin(pin: string, saltHex = randomToken(16)): Promise<string> {
  if (!/^\d{6,12}$/.test(pin)) throw new Error('PIN must contain 6 to 12 digits');
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(pin), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: fromHex(saltHex), iterations: PIN_ITERATIONS },
    key, 256,
  );
  return `pbkdf2-sha256$${PIN_ITERATIONS}$${saltHex}$${hex(new Uint8Array(bits))}`;
}
export async function verifyStaffPin(pin: string, encoded: string): Promise<boolean> {
  try {
    const [scheme, iterationsText, salt, expected] = encoded.split('$');
    const iterations = Number(iterationsText);
    if (scheme !== 'pbkdf2-sha256' || iterations !== PIN_ITERATIONS || !salt || !expected) return false;
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(pin), 'PBKDF2', false, ['deriveBits']);
    const bits = new Uint8Array(await crypto.subtle.deriveBits(
      { name: 'PBKDF2', hash: 'SHA-256', salt: fromHex(salt), iterations }, key, 256,
    ));
    const actual = fromHex(expected);
    if (actual.length !== bits.length) return false;
    let mismatch = 0;
    for (let i = 0; i < actual.length; i++) mismatch |= actual[i] ^ bits[i];
    return mismatch === 0;
  } catch {
    return false;
  }
}

type StaffRow = {
  business_id: string; staff_user_id: string; display_name: string; role: AuthPrincipal['role'];
  pin_hash: string | null; staff_status: string; outlet_id: string; outlet_status: string;
  business_status: string;
};
async function audit(db: D1Database, principal: AuthPrincipal | null, event: string, entityId: string, metadata = '{}') {
  if (!principal) return;
  await db.prepare(`INSERT INTO audit_events
    (id,business_id,outlet_id,actor_user_id,event_type,entity_type,entity_id,metadata_json)
    VALUES (?,?,?,?,?,?,?,?)`)
    .bind(crypto.randomUUID(), principal.businessId, principal.outletId, principal.staffUserId,
      event, 'auth', entityId, metadata).run();
}
async function recordFailure(db: D1Database, key: string, now: string) {
  await db.prepare(`INSERT INTO auth_login_attempts(attempt_key,failed_count,window_started_at,updated_at)
    VALUES (?,1,?,?)
    ON CONFLICT(attempt_key) DO UPDATE SET
      failed_count=CASE WHEN julianday(excluded.updated_at)-julianday(auth_login_attempts.window_started_at) > (15.0/1440.0)
        THEN 1 ELSE auth_login_attempts.failed_count+1 END,
      window_started_at=CASE WHEN julianday(excluded.updated_at)-julianday(auth_login_attempts.window_started_at) > (15.0/1440.0)
        THEN excluded.updated_at ELSE auth_login_attempts.window_started_at END,
      locked_until=CASE WHEN
        (CASE WHEN julianday(excluded.updated_at)-julianday(auth_login_attempts.window_started_at) > (15.0/1440.0)
          THEN 1 ELSE auth_login_attempts.failed_count+1 END) >= ?
        THEN strftime('%Y-%m-%dT%H:%M:%fZ', excluded.updated_at, '+15 minutes') ELSE NULL END,
      updated_at=excluded.updated_at`)
    .bind(key, now, now, MAX_FAILURES).run();
}
async function clearFailures(db: D1Database, key: string) {
  await db.prepare('DELETE FROM auth_login_attempts WHERE attempt_key=?').bind(key).run();
}
export async function authenticate(c: Context<AuthEnv>): Promise<AuthPrincipal | null> {
  const header = c.req.header('Authorization') || '';
  const match = /^Bearer ([a-f0-9]{64})$/i.exec(header);
  if (!match) return null;
  const tokenHash = await digest(match[1]);
  const row = await c.env.DB.prepare(`SELECT s.id AS session_id,s.business_id,s.staff_user_id,s.outlet_id,s.device_id,
      u.role,u.display_name
    FROM auth_sessions s
    JOIN staff_users u ON u.business_id=s.business_id AND u.id=s.staff_user_id
    JOIN businesses b ON b.id=s.business_id
    JOIN outlets o ON o.business_id=s.business_id AND o.id=s.outlet_id
    LEFT JOIN pos_devices d ON d.business_id=s.business_id AND d.id=s.device_id
    JOIN staff_outlet_access a ON a.business_id=s.business_id AND a.staff_user_id=s.staff_user_id AND a.outlet_id=s.outlet_id
    WHERE s.token_hash=? AND s.revoked_at IS NULL AND s.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ','now')
      AND u.status='active' AND b.status='active' AND o.status='active'
      AND (s.device_id IS NULL OR d.revoked_at IS NULL)`)
    .bind(tokenHash).first<any>();
  if (!row) return null;
  const principal: AuthPrincipal = {
    businessId: row.business_id, staffUserId: row.staff_user_id, outletId: row.outlet_id,
    sessionId: row.session_id, deviceId: row.device_id, role: row.role, displayName: row.display_name,
  };
  if (principal.deviceId) {
    await c.env.DB.prepare('UPDATE pos_devices SET last_seen_at=? WHERE business_id=? AND id=? AND revoked_at IS NULL')
      .bind(new Date().toISOString(), principal.businessId, principal.deviceId).run();
  }
  return principal;
}
function requirePrincipal(c: Context<AuthEnv>, roles?: AuthPrincipal['role'][]) {
  const p = c.get('principal');
  if (roles && !roles.includes(p.role)) return c.json({ error: 'forbidden' }, 403);
  return null;
}

export function registerAuthRoutes(app: Hono<AuthEnv>) {
  app.post('/auth/pin', async (c) => {
    const body = await c.req.json<{
      business_slug?: string; staff_user_id?: string; outlet_id?: string; pin?: string; device_label?: string;
    }>().catch(() => ({} as { business_slug?: string; staff_user_id?: string; outlet_id?: string; pin?: string; device_label?: string }));
    const slug = typeof body.business_slug === 'string' ? body.business_slug.trim().toLowerCase() : '';
    const staffId = typeof body.staff_user_id === 'string' ? body.staff_user_id.trim() : '';
    const outletId = typeof body.outlet_id === 'string' ? body.outlet_id.trim() : '';
    const pin = typeof body.pin === 'string' ? body.pin : '';
    const label = typeof body.device_label === 'string' ? body.device_label.trim().slice(0,80) : 'POS device';
    if (!/^[a-z0-9-]{2,80}$/.test(slug) || !staffId || staffId.length > 128 ||
        !outletId || outletId.length > 128 || !/^\d{6,12}$/.test(pin)) return c.json(GENERIC_LOGIN_ERROR, 401);

    const sourceIp = c.req.header('CF-Connecting-IP') || 'unknown';
    const attemptKey = await digest(`${slug}\0${staffId}\0${sourceIp}`);
    const now = new Date().toISOString();
    const throttle = await c.env.DB.prepare('SELECT locked_until FROM auth_login_attempts WHERE attempt_key=?')
      .bind(attemptKey).first<{ locked_until: string | null }>();
    if (throttle?.locked_until && throttle.locked_until > now) return c.json(GENERIC_LOGIN_ERROR, 401);

    const row = await c.env.DB.prepare(`SELECT b.id AS business_id,u.id AS staff_user_id,u.display_name,u.role,
        u.pin_hash,u.status AS staff_status,o.id AS outlet_id,o.status AS outlet_status,b.status AS business_status
      FROM businesses b
      JOIN staff_users u ON u.business_id=b.id
      JOIN outlets o ON o.business_id=b.id AND o.id=?
      JOIN staff_outlet_access a ON a.business_id=b.id AND a.staff_user_id=u.id AND a.outlet_id=o.id
      WHERE b.slug=? AND u.id=?`)
      .bind(outletId, slug, staffId).first<StaffRow>();
    const usable = !!row && row.staff_status === 'active' && row.outlet_status === 'active' &&
      row.business_status === 'active' && !!row.pin_hash;
    const pinOk = await verifyStaffPin(pin, usable ? row!.pin_hash! : await hashStaffPin('000000'));
    if (!usable || !pinOk) {
      await recordFailure(c.env.DB, attemptKey, now);
      return c.json(GENERIC_LOGIN_ERROR, 401);
    }
    await clearFailures(c.env.DB, attemptKey);
    const rawToken = randomToken(32);
    const tokenHash = await digest(rawToken);
    const deviceId = crypto.randomUUID();
    const sessionId = crypto.randomUUID();
    const expiresAt = new Date(Date.now() + SESSION_HOURS * 60 * 60 * 1000).toISOString();
    const principal: AuthPrincipal = {
      businessId: row!.business_id, staffUserId: row!.staff_user_id, outletId: row!.outlet_id,
      sessionId, deviceId, role: row!.role, displayName: row!.display_name,
    };
    const batch = await c.env.DB.batch([
      c.env.DB.prepare(`INSERT INTO pos_devices(id,business_id,outlet_id,staff_user_id,device_label,last_seen_at)
        VALUES (?,?,?,?,?,?)`).bind(deviceId, principal.businessId, principal.outletId, principal.staffUserId, label || 'POS device', now),
      c.env.DB.prepare(`INSERT INTO auth_sessions(id,business_id,staff_user_id,outlet_id,device_id,token_hash,expires_at)
        VALUES (?,?,?,?,?,?,?)`).bind(sessionId, principal.businessId, principal.staffUserId, principal.outletId, deviceId, tokenHash, expiresAt),
      c.env.DB.prepare(`INSERT INTO audit_events(id,business_id,outlet_id,actor_user_id,event_type,entity_type,entity_id,metadata_json)
        VALUES (?,?,?,?,?,?,?,?)`).bind(crypto.randomUUID(), principal.businessId, principal.outletId, principal.staffUserId,
          'auth.login.succeeded', 'session', sessionId, JSON.stringify({ device_id: deviceId })),
    ]);
    if (batch.some((result) => !result.success)) return c.json({ error: 'authentication unavailable' }, 503);
    return c.json({ token: rawToken, token_type: 'Bearer', expires_at: expiresAt,
      staff: { id: principal.staffUserId, display_name: principal.displayName, role: principal.role },
      outlet_id: principal.outletId, device_id: deviceId });
  });

  app.use('/auth/*', async (c, next) => {
    if (c.req.path === '/auth/pin') return next();
    const principal = await authenticate(c);
    if (!principal) return c.json({ error: 'unauthorized' }, 401);
    c.set('principal', principal);
    return next();
  });
  app.use('/devices/*', async (c, next) => {
    const principal = await authenticate(c);
    if (!principal) return c.json({ error: 'unauthorized' }, 401);
    c.set('principal', principal);
    return next();
  });

  app.get('/auth/me', (c) => {
    const denied = requirePrincipal(c); if (denied) return denied;
    const p = c.get('principal');
    return c.json({ staff: { id: p.staffUserId, display_name: p.displayName, role: p.role },
      business_id: p.businessId, outlet_id: p.outletId, device_id: p.deviceId });
  });
  app.post('/auth/logout', async (c) => {
    const denied = requirePrincipal(c); if (denied) return denied;
    const p = c.get('principal');
    const now = new Date().toISOString();
    await c.env.DB.prepare('UPDATE auth_sessions SET revoked_at=? WHERE business_id=? AND id=? AND revoked_at IS NULL')
      .bind(now, p.businessId, p.sessionId).run();
    await audit(c.env.DB, p, 'auth.session.revoked', p.sessionId);
    return c.json({ status: 'revoked' });
  });
  app.post('/devices/:deviceId/revoke', async (c) => {
    const denied = requirePrincipal(c, ['owner','manager']); if (denied) return denied;
    const p = c.get('principal');
    const deviceId = c.req.param('deviceId');
    const result = await c.env.DB.prepare(`UPDATE pos_devices SET revoked_at=?
      WHERE business_id=? AND outlet_id=? AND id=? AND revoked_at IS NULL`)
      .bind(new Date().toISOString(), p.businessId, p.outletId, deviceId).run();
    if (!result.meta.changes) return c.json({ error: 'device not found' }, 404);
    await audit(c.env.DB, p, 'auth.device.revoked', deviceId);
    return c.json({ status: 'revoked', device_id: deviceId });
  });
}
