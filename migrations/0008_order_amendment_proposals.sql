-- Short-lived, non-mutating proposals for waiter-to-manager saved-order approval.
-- This slice deliberately does not implement manager approval or order mutation.

CREATE TABLE order_amendment_proposals (
  id TEXT NOT NULL,
  business_id TEXT NOT NULL,
  outlet_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  proposal_uuid TEXT NOT NULL,
  requester_user_id TEXT NOT NULL,
  requester_device_id TEXT NOT NULL,
  expected_revision INTEGER NOT NULL CHECK (expected_revision >= 1),
  canonical_payload_json TEXT NOT NULL CHECK (json_valid(canonical_payload_json)),
  payload_hash TEXT NOT NULL CHECK (length(payload_hash) = 64),
  state TEXT NOT NULL DEFAULT 'awaiting_manager'
    CHECK (state IN ('awaiting_manager','accepted','rejected','expired','stale','cancelled')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  terminal_reason TEXT,
  PRIMARY KEY (business_id, id),
  UNIQUE (business_id, requester_device_id, proposal_uuid),
  FOREIGN KEY (business_id, outlet_id) REFERENCES outlets(business_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (business_id, order_id) REFERENCES orders(business_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (business_id, requester_user_id) REFERENCES staff_users(business_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (business_id, requester_device_id) REFERENCES pos_devices(business_id, id) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX uq_one_awaiting_amendment_proposal_per_order
  ON order_amendment_proposals(business_id, order_id)
  WHERE state = 'awaiting_manager';
CREATE INDEX idx_amendment_proposals_requester
  ON order_amendment_proposals(business_id, requester_user_id, created_at);
CREATE INDEX idx_amendment_proposals_expiry
  ON order_amendment_proposals(business_id, state, expires_at);

-- Proposal identity and submitted payload are immutable. Only lifecycle state
-- and its terminal metadata may change.
CREATE TRIGGER trg_amendment_proposal_payload_immutable
BEFORE UPDATE OF id,business_id,outlet_id,order_id,proposal_uuid,requester_user_id,
  requester_device_id,expected_revision,canonical_payload_json,payload_hash,created_at,expires_at
ON order_amendment_proposals
BEGIN
  SELECT RAISE(ABORT, 'amendment proposal payload is immutable');
END;

CREATE TRIGGER trg_amendment_proposal_terminal_state
BEFORE UPDATE OF state ON order_amendment_proposals
WHEN OLD.state <> 'awaiting_manager' OR NEW.state = 'awaiting_manager'
BEGIN
  SELECT RAISE(ABORT, 'amendment proposal terminal state cannot be changed');
END;

CREATE TRIGGER trg_amendment_proposal_no_delete
BEFORE DELETE ON order_amendment_proposals
BEGIN
  SELECT RAISE(ABORT, 'amendment proposals cannot be deleted');
END;
