import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { HubIdentity, HubRole, HubScope } from '../src/local-kitchen-hub';

export type PairingRole = HubRole;
export type PairingCode = {
  code: string;
  businessId: string;
  outletId: string;
  role: PairingRole;
  deviceLabel: string;
  expiresAt: string;
};
export type PairedDevice = {
  deviceId: string;
  businessId: string;
  outletId: string;
  role: PairingRole;
  deviceLabel: string;
};
export type PairingResult = {
  token: string;
  cloudApiBaseUrl?: string;
  businessSlug?: string;
  tokenType: 'Bearer';
  expiresAt: string;
  device: PairedDevice;
};

const ROLES: PairingRole[] = ['owner', 'manager', 'cashier', 'waiter', 'kitchen'];
const DEFAULT_CODE_TTL_MS = 3 * 60 * 1000;
const DEFAULT_TOKEN_TTL_MS = 90 * 24 * 60 * 60 * 1000;

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}
function opaqueSecret(): string {
  return randomBytes(32).toString('base64url');
}
function safeLabel(value: string): string {
  const label = value.trim().replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 80);
  if (!label) throw new TypeError('device label is required');
  return label;
}
function validScope(scope: HubScope): void {
  if (!scope.businessId || scope.businessId.length > 128 || !scope.outletId || scope.outletId.length > 128) {
    throw new TypeError('pairing scope is invalid');
  }
}

type DeviceRow = {
  device_id: string;
  business_id: string;
  outlet_id: string;
  role: PairingRole;
  device_label: string;
  expires_at: string;
  revoked_at: string | null;
};

export class HubPairingService {
  private readonly db: DatabaseSync;

  constructor(
    readonly filename: string,
    private readonly now = Date.now,
    private readonly codeTtlMs = DEFAULT_CODE_TTL_MS,
    private readonly tokenTtlMs = DEFAULT_TOKEN_TTL_MS,
    private readonly cloudConfig?: { apiBaseUrl: string; businessSlug: string },
  ) {
    if (cloudConfig) {
      const api = new URL(cloudConfig.apiBaseUrl);
      const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(api.hostname);
      if ((api.protocol !== 'https:' && !(api.protocol === 'http:' && loopback)) ||
          api.username || api.password || api.search || api.hash ||
          !/^[a-z0-9-]{2,80}$/.test(cloudConfig.businessSlug)) {
        throw new TypeError('cloud POS configuration is invalid');
      }
    }
    this.db = new DatabaseSync(filename);
    this.db.exec(`
      PRAGMA foreign_keys = ON;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS local_hub_pairing_codes (
        code_hash TEXT PRIMARY KEY,
        business_id TEXT NOT NULL,
        outlet_id TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('owner','manager','cashier','waiter','kitchen')),
        device_label TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 5),
        consumed_at TEXT
      );

      CREATE TABLE IF NOT EXISTS local_hub_devices (
        device_id TEXT PRIMARY KEY,
        business_id TEXT NOT NULL,
        outlet_id TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('owner','manager','cashier','waiter','kitchen')),
        device_label TEXT NOT NULL,
        created_at TEXT NOT NULL,
        last_seen_at TEXT,
        revoked_at TEXT
      );
      CREATE INDEX IF NOT EXISTS local_hub_devices_scope
        ON local_hub_devices (business_id, outlet_id, revoked_at);

      CREATE TABLE IF NOT EXISTS local_hub_tokens (
        token_hash TEXT PRIMARY KEY,
        device_id TEXT NOT NULL REFERENCES local_hub_devices(device_id),
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        revoked_at TEXT,
        rotated_to_hash TEXT
      );
      CREATE INDEX IF NOT EXISTS local_hub_tokens_device
        ON local_hub_tokens (device_id, revoked_at);
    `);
  }

  close(): void {
    this.db.close();
  }

  private transaction<T>(work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* preserve original error */ }
      throw error;
    }
  }

  createPairingCode(scope: HubScope, role: PairingRole, deviceLabel: string): PairingCode {
    validScope(scope);
    if (!ROLES.includes(role)) throw new TypeError('pairing role is invalid');
    const label = safeLabel(deviceLabel);
    const code = opaqueSecret();
    const createdAt = new Date(this.now());
    const expiresAt = new Date(createdAt.getTime() + this.codeTtlMs);
    this.db.prepare(`
      INSERT INTO local_hub_pairing_codes
        (code_hash,business_id,outlet_id,role,device_label,created_at,expires_at)
      VALUES (?,?,?,?,?,?,?)
    `).run(
      sha256(code), scope.businessId, scope.outletId, role, label,
      createdAt.toISOString(), expiresAt.toISOString(),
    );
    return {
      code, businessId: scope.businessId, outletId: scope.outletId,
      role, deviceLabel: label, expiresAt: expiresAt.toISOString(),
    };
  }

  exchange(pairingCode: string, requestedLabel?: string): PairingResult {
    if (typeof pairingCode !== 'string' || !/^[A-Za-z0-9_-]{40,50}$/.test(pairingCode)) {
      throw new Error('invalid_pairing_code');
    }
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    return this.transaction(() => {
      const row = this.db.prepare(`
        SELECT code_hash,business_id,outlet_id,role,device_label,expires_at,attempts,consumed_at
        FROM local_hub_pairing_codes WHERE code_hash=?
      `).get(sha256(pairingCode)) as {
        business_id: string; outlet_id: string; role: PairingRole; device_label: string;
        expires_at: string; attempts: number; consumed_at: string | null;
      } | undefined;
      if (!row || row.consumed_at || row.attempts >= 5 || row.expires_at <= nowIso) {
        throw new Error('invalid_pairing_code');
      }
      const deviceLabel = requestedLabel ? safeLabel(requestedLabel) : row.device_label;
      const deviceId = randomUUID();
      const token = opaqueSecret();
      const tokenHash = sha256(token);
      const expiresAt = new Date(nowMs + this.tokenTtlMs).toISOString();

      this.db.prepare(`
        UPDATE local_hub_pairing_codes SET consumed_at=? WHERE code_hash=? AND consumed_at IS NULL
      `).run(nowIso, sha256(pairingCode));
      this.db.prepare(`
        INSERT INTO local_hub_devices
          (device_id,business_id,outlet_id,role,device_label,created_at,last_seen_at)
        VALUES (?,?,?,?,?,?,?)
      `).run(deviceId, row.business_id, row.outlet_id, row.role, deviceLabel, nowIso, nowIso);
      this.db.prepare(`
        INSERT INTO local_hub_tokens(token_hash,device_id,created_at,expires_at)
        VALUES (?,?,?,?)
      `).run(tokenHash, deviceId, nowIso, expiresAt);

      return {
        token, tokenType: 'Bearer', expiresAt,
        ...(this.cloudConfig ? { cloudApiBaseUrl: this.cloudConfig.apiBaseUrl.replace(/\/+$/, ''), businessSlug: this.cloudConfig.businessSlug } : {}),
        device: {
          deviceId, businessId: row.business_id, outletId: row.outlet_id,
          role: row.role, deviceLabel,
        },
      };
    });
  }

  authenticate(token: string): HubIdentity | null {
    if (typeof token !== 'string' || token.length < 40 || token.length > 128) return null;
    const nowIso = new Date(this.now()).toISOString();
    const row = this.db.prepare(`
      SELECT d.device_id,d.business_id,d.outlet_id,d.role,d.device_label,t.expires_at,t.revoked_at AS token_revoked,d.revoked_at AS device_revoked
      FROM local_hub_tokens t JOIN local_hub_devices d ON d.device_id=t.device_id
      WHERE t.token_hash=?
    `).get(sha256(token)) as (DeviceRow & { token_revoked: string | null; device_revoked: string | null }) | undefined;
    if (!row || row.token_revoked || row.device_revoked || row.expires_at <= nowIso) return null;
    this.db.prepare('UPDATE local_hub_devices SET last_seen_at=? WHERE device_id=? AND revoked_at IS NULL')
      .run(nowIso, row.device_id);
    return {
      businessId: row.business_id, outletId: row.outlet_id,
      deviceId: row.device_id, role: row.role,
    };
  }

  rotate(token: string): PairingResult {
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    return this.transaction(() => {
      const identity = this.authenticate(token);
      if (!identity) throw new Error('unauthorized');
      const currentHash = sha256(token);
      const replacement = opaqueSecret();
      const replacementHash = sha256(replacement);
      const expiresAt = new Date(nowMs + this.tokenTtlMs).toISOString();
      const inserted = this.db.prepare(`
        INSERT INTO local_hub_tokens(token_hash,device_id,created_at,expires_at)
        VALUES (?,?,?,?)
      `).run(replacementHash, identity.deviceId, nowIso, expiresAt);
      if (Number(inserted.changes) !== 1) throw new Error('token_rotation_failed');
      const updated = this.db.prepare(`
        UPDATE local_hub_tokens SET revoked_at=?,rotated_to_hash=?
        WHERE token_hash=? AND revoked_at IS NULL
      `).run(nowIso, replacementHash, currentHash);
      if (Number(updated.changes) !== 1) throw new Error('token_rotation_failed');
      const device = this.db.prepare(`
        SELECT device_id,business_id,outlet_id,role,device_label
        FROM local_hub_devices WHERE device_id=?
      `).get(identity.deviceId) as {
        device_id: string; business_id: string; outlet_id: string; role: PairingRole; device_label: string;
      };
      return {
        token: replacement, tokenType: 'Bearer', expiresAt,
        ...(this.cloudConfig ? { cloudApiBaseUrl: this.cloudConfig.apiBaseUrl.replace(/\/+$/, ''), businessSlug: this.cloudConfig.businessSlug } : {}),
        device: {
          deviceId: device.device_id, businessId: device.business_id, outletId: device.outlet_id,
          role: device.role, deviceLabel: device.device_label,
        },
      };
    });
  }

  revokeDevice(actor: HubIdentity, deviceId: string): void {
    if (actor.role !== 'owner' && actor.role !== 'manager') throw new Error('role_forbidden');
    const nowIso = new Date(this.now()).toISOString();
    this.transaction(() => {
      const target = this.db.prepare(`
        SELECT role FROM local_hub_devices
        WHERE device_id=? AND business_id=? AND outlet_id=? AND revoked_at IS NULL
      `).get(deviceId, actor.businessId, actor.outletId) as { role: PairingRole } | undefined;
      if (!target) throw new Error('device_not_found');
      if (actor.role === 'manager' && (target.role === 'owner' || target.role === 'manager')) {
        throw new Error('role_forbidden');
      }
      const result = this.db.prepare(`
        UPDATE local_hub_devices SET revoked_at=?
        WHERE device_id=? AND business_id=? AND outlet_id=? AND revoked_at IS NULL
      `).run(nowIso, deviceId, actor.businessId, actor.outletId);
      if (Number(result.changes) !== 1) throw new Error('device_not_found');
      this.db.prepare(`
        UPDATE local_hub_tokens SET revoked_at=?
        WHERE device_id=? AND revoked_at IS NULL
      `).run(nowIso, deviceId);
    });
  }
}
