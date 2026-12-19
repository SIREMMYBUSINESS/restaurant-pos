export type PosStaffRole = 'owner' | 'manager' | 'cashier' | 'waiter' | 'kitchen';
export type PosStaffSession = {
  token: string;
  businessId: string;
  outletId: string;
  deviceId: string;
  staffId: string;
  displayName: string;
  role: PosStaffRole;
  expiresAt: string;
};

export type PosSessionLogin = {
  apiBaseUrl: string;
  businessSlug: string;
  staffUserId: string;
  outletId: string;
  pin: string;
  deviceLabel: string;
  fetcher?: typeof fetch;
};

/** PIN credentials are sent only to the authenticated API and are never persisted. */
export async function loginPosStaff(options: PosSessionLogin): Promise<PosStaffSession> {
  const root = new URL(options.apiBaseUrl);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(root.hostname);
  if ((root.protocol !== 'https:' && !(root.protocol === 'http:' && loopback)) ||
      root.username || root.password || root.search || root.hash) {
    throw new TypeError('POS API URL must use HTTPS outside loopback and contain no credentials, query or fragment');
  }
  if (!/^[a-z0-9-]{2,80}$/.test(options.businessSlug.trim().toLowerCase()) ||
      !options.staffUserId.trim() || !options.outletId.trim() || !/^\\d{6,12}$/.test(options.pin)) {
    throw new TypeError('Business, staff, outlet and a 6–12 digit PIN are required');
  }
  const fetcher = options.fetcher ?? fetch;
  const base = root.toString().replace(/\\/+$/, '');
  const response = await fetcher(`${base}/auth/pin`, {
    method: 'POST',
    cache: 'no-store',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      business_slug: options.businessSlug.trim().toLowerCase(),
      staff_user_id: options.staffUserId.trim(),
      outlet_id: options.outletId.trim(),
      pin: options.pin,
      device_label: options.deviceLabel.trim().slice(0, 80) || 'POS device',
    }),
  });
  const body = await response.json().catch(() => ({})) as Record<string, unknown>;
  if (!response.ok || typeof body.token !== 'string' || typeof body.expires_at !== 'string' ||
      typeof body.device_id !== 'string') {
    throw new Error(typeof body.error === 'string' ? body.error : 'Staff sign-in failed.');
  }
  const meResponse = await fetcher(`${base}/auth/me`, {
    headers: { authorization: `Bearer ${body.token}` }, cache: 'no-store',
  });
  const me = await meResponse.json().catch(() => ({})) as Record<string, unknown>;
  const staff = me.staff as Record<string, unknown> | undefined;
  const role = staff?.role;
  if (!meResponse.ok || typeof me.business_id !== 'string' || typeof me.outlet_id !== 'string' ||
      typeof me.device_id !== 'string' || typeof staff?.id !== 'string' ||
      typeof staff.display_name !== 'string' ||
      !['owner', 'manager', 'cashier', 'waiter', 'kitchen'].includes(String(role)) ||
      me.device_id !== body.device_id || me.outlet_id !== options.outletId) {
    throw new Error('Authenticated POS session scope could not be verified.');
  }
  return {
    token: body.token,
    businessId: me.business_id,
    outletId: me.outlet_id,
    deviceId: me.device_id,
    staffId: staff.id,
    displayName: staff.display_name,
    role: role as PosStaffRole,
    expiresAt: body.expires_at,
  };
}
