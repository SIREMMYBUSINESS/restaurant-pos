-- Saved-order amendment ledger foundation.
-- This migration adds revision metadata and immutable amendment records only.
-- It does not change accepted order contents or enable amendment API writes.

ALTER TABLE orders ADD COLUMN revision_number INTEGER NOT NULL DEFAULT 1
  CHECK (revision_number >= 1);

CREATE TABLE order_amendments (
  id TEXT NOT NULL,
  business_id TEXT NOT NULL,
  outlet_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  amendment_id TEXT NOT NULL,
  expected_revision INTEGER NOT NULL CHECK (expected_revision >= 1),
  resulting_revision INTEGER NOT NULL CHECK (resulting_revision = expected_revision + 1),
  actor_user_id TEXT NOT NULL,
  actor_role TEXT NOT NULL CHECK (actor_role IN ('owner','manager')),
  actor_device_id TEXT NOT NULL,
  authorization_mode TEXT NOT NULL CHECK (authorization_mode IN ('online','offline')),
  authorization_at TEXT NOT NULL,
  reason TEXT NOT NULL CHECK (length(reason) BETWEEN 1 AND 500),
  payload_hash TEXT NOT NULL CHECK (length(payload_hash) = 64),
  before_snapshot_json TEXT NOT NULL CHECK (json_valid(before_snapshot_json)),
  after_snapshot_json TEXT NOT NULL CHECK (json_valid(after_snapshot_json)),
  pricing_snapshot_json TEXT NOT NULL CHECK (json_valid(pricing_snapshot_json)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (business_id, id),
  UNIQUE (business_id, order_id, amendment_id),
  UNIQUE (business_id, order_id, resulting_revision),
  FOREIGN KEY (business_id, outlet_id) REFERENCES outlets(business_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (business_id, order_id) REFERENCES orders(business_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (business_id, actor_user_id) REFERENCES staff_users(business_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (business_id, actor_device_id) REFERENCES pos_devices(business_id, id) ON DELETE RESTRICT
);
CREATE INDEX idx_order_amendments_order_revision
  ON order_amendments(business_id, order_id, resulting_revision);

-- The ledger is append-only. Corrections are represented by later revisions,
-- never by rewriting prior amendment records.
CREATE TRIGGER trg_order_amendments_no_update
BEFORE UPDATE ON order_amendments
BEGIN
  SELECT RAISE(ABORT, 'order amendment ledger is append-only');
END;

CREATE TRIGGER trg_order_amendments_no_delete
BEFORE DELETE ON order_amendments
BEGIN
  SELECT RAISE(ABORT, 'order amendment ledger is append-only');
END;

-- The projection revision can only advance by one and must have a matching
-- ledger entry. API implementation must update the projection and insert the
-- ledger row in the same D1 batch.
CREATE TRIGGER trg_order_revision_advance_guard
BEFORE UPDATE OF revision_number ON orders
WHEN NEW.revision_number <> OLD.revision_number
BEGIN
  SELECT CASE WHEN NEW.revision_number <> OLD.revision_number + 1
    THEN RAISE(ABORT, 'order revision must advance exactly one step') END;
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM order_amendments a
    WHERE a.business_id=OLD.business_id AND a.order_id=OLD.id
      AND a.expected_revision=OLD.revision_number
      AND a.resulting_revision=NEW.revision_number
  ) THEN RAISE(ABORT, 'order revision requires a matching amendment ledger entry') END;
END;
