-- Staff authentication controls. Existing staff PINs remain unset until an owner provisions them.
-- Attempts are keyed by a one-way digest of business, staff identifier and source IP.
CREATE TABLE auth_login_attempts (
  attempt_key TEXT PRIMARY KEY,
  failed_count INTEGER NOT NULL DEFAULT 0 CHECK (failed_count >= 0),
  window_started_at TEXT NOT NULL,
  locked_until TEXT,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX idx_auth_login_attempts_lock ON auth_login_attempts(locked_until);

-- A device must be explicitly assigned to an outlet the staff member may access.
CREATE TRIGGER trg_pos_device_outlet_access_insert
BEFORE INSERT ON pos_devices
WHEN NOT EXISTS (
  SELECT 1 FROM staff_outlet_access a
  WHERE a.business_id = NEW.business_id
    AND a.staff_user_id = NEW.staff_user_id
    AND a.outlet_id = NEW.outlet_id
)
BEGIN
  SELECT RAISE(ABORT, 'staff member is not assigned to device outlet');
END;

CREATE TRIGGER trg_pos_device_outlet_access_update
BEFORE UPDATE OF business_id, staff_user_id, outlet_id ON pos_devices
WHEN NOT EXISTS (
  SELECT 1 FROM staff_outlet_access a
  WHERE a.business_id = NEW.business_id
    AND a.staff_user_id = NEW.staff_user_id
    AND a.outlet_id = NEW.outlet_id
)
BEGIN
  SELECT RAISE(ABORT, 'staff member is not assigned to device outlet');
END;

CREATE TRIGGER trg_auth_session_device_scope_insert
BEFORE INSERT ON auth_sessions
WHEN NEW.device_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM pos_devices d
  WHERE d.business_id = NEW.business_id
    AND d.id = NEW.device_id
    AND d.staff_user_id = NEW.staff_user_id
    AND d.outlet_id = NEW.outlet_id
    AND d.revoked_at IS NULL
)
BEGIN
  SELECT RAISE(ABORT, 'session device does not match staff and outlet');
END;

CREATE TRIGGER trg_auth_session_outlet_access_insert
BEFORE INSERT ON auth_sessions
WHEN NOT EXISTS (
  SELECT 1 FROM staff_outlet_access a
  WHERE a.business_id = NEW.business_id
    AND a.staff_user_id = NEW.staff_user_id
    AND a.outlet_id = NEW.outlet_id
)
BEGIN
  SELECT RAISE(ABORT, 'staff member is not assigned to session outlet');
END;

-- Revoking a device invalidates every session bound to it.
CREATE TRIGGER trg_pos_device_revoke_sessions
AFTER UPDATE OF revoked_at ON pos_devices
WHEN OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL
BEGIN
  UPDATE auth_sessions
  SET revoked_at = NEW.revoked_at
  WHERE business_id = NEW.business_id
    AND device_id = NEW.id
    AND revoked_at IS NULL;
END;

-- Removing outlet access revokes sessions and devices scoped to that outlet.
CREATE TRIGGER trg_staff_outlet_access_delete_revoke
AFTER DELETE ON staff_outlet_access
BEGIN
  UPDATE auth_sessions
  SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
  WHERE business_id = OLD.business_id
    AND staff_user_id = OLD.staff_user_id
    AND outlet_id = OLD.outlet_id
    AND revoked_at IS NULL;
  UPDATE pos_devices
  SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
  WHERE business_id = OLD.business_id
    AND staff_user_id = OLD.staff_user_id
    AND outlet_id = OLD.outlet_id
    AND revoked_at IS NULL;
END;

-- Session identity and credential digests are immutable; revocation is one-way.
CREATE TRIGGER trg_auth_session_identity_immutable
BEFORE UPDATE OF id, business_id, staff_user_id, outlet_id, device_id, token_hash, created_at, expires_at
ON auth_sessions
BEGIN
  SELECT RAISE(ABORT, 'session identity, token digest and expiry are immutable');
END;

CREATE TRIGGER trg_auth_session_revocation_one_way
BEFORE UPDATE OF revoked_at ON auth_sessions
WHEN OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS NULL
BEGIN
  SELECT RAISE(ABORT, 'session revocation cannot be reversed');
END;

CREATE TRIGGER trg_pos_device_identity_immutable
BEFORE UPDATE OF id, business_id, outlet_id, staff_user_id, created_at ON pos_devices
BEGIN
  SELECT RAISE(ABORT, 'device identity and outlet binding are immutable');
END;

CREATE TRIGGER trg_pos_device_revocation_one_way
BEFORE UPDATE OF revoked_at ON pos_devices
WHEN OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS NULL
BEGIN
  SELECT RAISE(ABORT, 'device revocation cannot be reversed');
END;
