import type { AuthPrincipal } from './auth';
import { hashStaffPin, verifyStaffPin } from './auth';

export type AmendmentReauthorizationResult =
  | { authorized: true; actorUserId: string; actorRole: 'owner' | 'manager'; authorizedAt: string }
  | { authorized: false; reason: 'device_required' | 'locked' | 'not_authorized' };

const MAX_FAILURES = 5;
const LOCK_MINUTES = 15;

async function sha256(value: string): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)));
  return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * Re-verifies the current owner/manager PIN for one online correction attempt.
 * This function never returns or persists the PIN or its hash. Call it only
 * after authenticate() has validated the caller's current bearer session.
 */
export async function reauthorizeSavedOrderAmendment(
  db: D1Database,
  principal: AuthPrincipal,
  pin: string,
  now = new Date().toISOString(),
): Promise<AmendmentReauthorizationResult> {
  if (!principal.deviceId) return { authorized: false, reason: 'device_required' };

  const attemptKey = await sha256(
    `order-amendment\0${principal.businessId}\0${principal.outletId}\0${principal.deviceId}\0${principal.staffUserId}`,
  );
  const throttle = await db.prepare(
    'SELECT locked_until FROM auth_login_attempts WHERE attempt_key=?',
  ).bind(attemptKey).first<{ locked_until: string | null }>();
  if (throttle?.locked_until && throttle.locked_until > now) {
    return { authorized: false, reason: 'locked' };
  }

  const staff = await db.prepare(`SELECT u.pin_hash,u.role,u.status,d.revoked_at
    FROM staff_users u
    JOIN staff_outlet_access a
      ON a.business_id=u.business_id AND a.staff_user_id=u.id AND a.outlet_id=?
    JOIN pos_devices d
      ON d.business_id=u.business_id AND d.staff_user_id=u.id
        AND d.outlet_id=a.outlet_id AND d.id=?
    WHERE u.business_id=? AND u.id=?`)
    .bind(principal.outletId, principal.deviceId, principal.businessId, principal.staffUserId)
    .first<{ pin_hash: string | null; role: string; status: string; revoked_at: string | null }>();

  const eligible = !!staff && staff.status === 'active' &&
    (staff.role === 'owner' || staff.role === 'manager') && staff.revoked_at === null &&
    typeof staff.pin_hash === 'string';
  const pinValid = eligible && /^\d{6,12}$/.test(pin) &&
    await verifyStaffPin(pin, staff!.pin_hash!);

  if (!pinValid) {
    await db.prepare(`INSERT INTO auth_login_attempts(attempt_key,failed_count,window_started_at,updated_at)
      VALUES (?,1,?,?)
      ON CONFLICT(attempt_key) DO UPDATE SET
        failed_count=CASE
          WHEN julianday(excluded.updated_at)-julianday(auth_login_attempts.window_started_at) > (15.0/1440.0)
          THEN 1 ELSE auth_login_attempts.failed_count+1 END,
        window_started_at=CASE
          WHEN julianday(excluded.updated_at)-julianday(auth_login_attempts.window_started_at) > (15.0/1440.0)
          THEN excluded.updated_at ELSE auth_login_attempts.window_started_at END,
        locked_until=CASE
          WHEN (CASE
            WHEN julianday(excluded.updated_at)-julianday(auth_login_attempts.window_started_at) > (15.0/1440.0)
            THEN 1 ELSE auth_login_attempts.failed_count+1 END) >= ?
          THEN strftime('%Y-%m-%dT%H:%M:%fZ',excluded.updated_at,'+15 minutes')
          ELSE NULL END,
        updated_at=excluded.updated_at`)
      .bind(attemptKey, now, now, MAX_FAILURES).run();
    return { authorized: false, reason: 'not_authorized' };
  }

  await db.prepare('DELETE FROM auth_login_attempts WHERE attempt_key=?').bind(attemptKey).run();
  return {
    authorized: true,
    actorUserId: principal.staffUserId,
    actorRole: staff!.role as 'owner' | 'manager',
    authorizedAt: now,
  };
}

/**
 * Verifies a second staff member's fresh PIN for a same-terminal proposal
 * decision. The authenticated requester session remains the bearer principal;
 * no manager session or replacement token is issued.
 */
export async function reauthorizeManagerApproval(
  db: D1Database,
  requester: AuthPrincipal,
  approverUserId: string,
  pin: string,
  now = new Date().toISOString(),
): Promise<AmendmentReauthorizationResult> {
  if (!requester.deviceId || !['waiter', 'cashier'].includes(requester.role) ||
      !approverUserId || approverUserId.length > 128 || approverUserId === requester.staffUserId) {
    return { authorized: false, reason: 'device_required' };
  }
  const attemptKey = await sha256(
    'order-amendment-approval\0' + requester.businessId + '\0' + requester.outletId +
    '\0' + requester.deviceId + '\0' + approverUserId,
  );
  const throttle = await db.prepare('SELECT locked_until FROM auth_login_attempts WHERE attempt_key=?')
    .bind(attemptKey).first<{ locked_until: string | null }>();
  if (throttle?.locked_until && throttle.locked_until > now) return { authorized: false, reason: 'locked' };

  const staff = await db.prepare(`SELECT u.pin_hash,u.role,u.status
    FROM staff_users u
    JOIN staff_outlet_access a
      ON a.business_id=u.business_id AND a.staff_user_id=u.id AND a.outlet_id=?
    WHERE u.business_id=? AND u.id=?`)
    .bind(requester.outletId, requester.businessId, approverUserId)
    .first<{ pin_hash: string | null; role: string; status: string }>();
  const eligible = !!staff && staff.status === 'active' &&
    (staff.role === 'owner' || staff.role === 'manager') && typeof staff.pin_hash === 'string';
  const encodedPin = eligible ? staff!.pin_hash! : await hashStaffPin('000000');
  const verifiedPin = /^\d{6,12}$/.test(pin) && await verifyStaffPin(pin, encodedPin);
  const pinValid = eligible && verifiedPin;
  if (!pinValid) {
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
          THEN strftime('%Y-%m-%dT%H:%M:%fZ',excluded.updated_at,'+15 minutes') ELSE NULL END,
        updated_at=excluded.updated_at`)
      .bind(attemptKey, now, now, MAX_FAILURES).run();
    return { authorized: false, reason: 'not_authorized' };
  }
  await db.prepare('DELETE FROM auth_login_attempts WHERE attempt_key=?').bind(attemptKey).run();
  return {
    authorized: true,
    actorUserId: approverUserId,
    actorRole: staff!.role as 'owner' | 'manager',
    authorizedAt: now,
  };
}
