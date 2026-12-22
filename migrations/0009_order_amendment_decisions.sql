-- Persist the manager identity and timestamp for a terminal proposal decision.
-- PIN material is deliberately never stored.
ALTER TABLE order_amendment_proposals ADD COLUMN decided_by_user_id TEXT;
ALTER TABLE order_amendment_proposals ADD COLUMN decided_by_device_id TEXT;
ALTER TABLE order_amendment_proposals ADD COLUMN decision_at TEXT;
ALTER TABLE order_amendment_proposals ADD COLUMN decision_result_json TEXT CHECK (decision_result_json IS NULL OR json_valid(decision_result_json));

CREATE INDEX idx_amendment_proposals_decision_actor
  ON order_amendment_proposals(business_id, decided_by_user_id, decision_at);

CREATE TRIGGER trg_amendment_proposal_decision_guard
BEFORE UPDATE OF state ON order_amendment_proposals
WHEN NEW.state IN ('accepted','rejected')
BEGIN
  SELECT CASE WHEN OLD.state <> 'awaiting_manager'
    THEN RAISE(ABORT, 'only a pending proposal can be decided') END;
  SELECT CASE WHEN NEW.decided_by_user_id IS NULL OR NEW.decided_by_device_id IS NULL OR NEW.decision_at IS NULL
    THEN RAISE(ABORT, 'proposal decision requires an approver and timestamp') END;
  SELECT CASE WHEN NEW.decided_by_user_id = OLD.requester_user_id
    THEN RAISE(ABORT, 'requester cannot approve or reject their own proposal') END;
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM staff_users u
    JOIN staff_outlet_access a
      ON a.business_id=u.business_id AND a.staff_user_id=u.id AND a.outlet_id=OLD.outlet_id
    JOIN pos_devices d
      ON d.business_id=u.business_id AND d.staff_user_id=u.id
        AND d.outlet_id=OLD.outlet_id AND d.id=NEW.decided_by_device_id
    JOIN auth_sessions s
      ON s.business_id=u.business_id AND s.staff_user_id=u.id
        AND s.outlet_id=OLD.outlet_id AND s.device_id=d.id
    WHERE u.business_id=OLD.business_id AND u.id=NEW.decided_by_user_id
      AND u.status='active' AND u.role IN ('owner','manager')
      AND d.revoked_at IS NULL AND s.revoked_at IS NULL
      AND s.expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now')
  ) THEN RAISE(ABORT, 'proposal decision actor must have an active owner/manager paired session at this outlet') END;
END;

CREATE TRIGGER trg_amendment_proposal_decision_immutable
BEFORE UPDATE OF decided_by_user_id,decided_by_device_id,decision_at,decision_result_json ON order_amendment_proposals
WHEN OLD.decided_by_user_id IS NOT NULL OR OLD.decision_at IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'proposal decision identity is immutable');
END;

-- The ledger insert is the database-level fence against cancellation, expiry,
-- requester-device revocation, or a competing decision racing the approval.
CREATE TRIGGER trg_order_amendment_requires_live_proposal
BEFORE INSERT ON order_amendments
WHEN EXISTS (
  SELECT 1 FROM order_amendment_proposals p
  WHERE p.business_id=NEW.business_id AND p.order_id=NEW.order_id
    AND p.proposal_uuid=NEW.amendment_id
)
BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM order_amendment_proposals p
    JOIN staff_users requester
      ON requester.business_id=p.business_id AND requester.id=p.requester_user_id
    JOIN pos_devices d
      ON d.business_id=p.business_id AND d.id=p.requester_device_id
        AND d.staff_user_id=p.requester_user_id AND d.outlet_id=p.outlet_id
    JOIN auth_sessions s
      ON s.business_id=p.business_id AND s.staff_user_id=p.requester_user_id
        AND s.device_id=p.requester_device_id AND s.outlet_id=p.outlet_id
    JOIN staff_users approver
      ON approver.business_id=NEW.business_id AND approver.id=NEW.actor_user_id
    JOIN pos_devices approver_device
      ON approver_device.business_id=NEW.business_id AND approver_device.id=NEW.actor_device_id
        AND approver_device.staff_user_id=approver.id AND approver_device.outlet_id=p.outlet_id
    JOIN auth_sessions approver_session
      ON approver_session.business_id=NEW.business_id AND approver_session.staff_user_id=approver.id
        AND approver_session.device_id=approver_device.id AND approver_session.outlet_id=p.outlet_id
    JOIN staff_outlet_access approver_access
      ON approver_access.business_id=approver.business_id AND approver_access.staff_user_id=approver.id
        AND approver_access.outlet_id=p.outlet_id
    WHERE p.business_id=NEW.business_id AND p.order_id=NEW.order_id
      AND p.proposal_uuid=NEW.amendment_id AND p.outlet_id=NEW.outlet_id AND p.state='awaiting_manager'
      AND p.expected_revision=NEW.expected_revision
      AND p.expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now')
      AND p.requester_user_id<>NEW.actor_user_id
      AND requester.status='active' AND requester.role IN ('waiter','cashier')
      AND d.revoked_at IS NULL AND s.revoked_at IS NULL
      AND s.expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now')
      AND approver.status='active' AND approver.role=NEW.actor_role AND approver.role IN ('owner','manager')
      AND approver_device.revoked_at IS NULL AND approver_session.revoked_at IS NULL
      AND approver_session.expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now')
  ) THEN RAISE(ABORT, 'amendment proposal is no longer eligible for approval') END;
END;

-- Acceptance is valid only after the matching ledger and order revision have
-- been written in the same database batch.
CREATE TRIGGER trg_amendment_proposal_accept_guard
BEFORE UPDATE OF state ON order_amendment_proposals
WHEN NEW.state='accepted'
BEGIN
  SELECT CASE WHEN NEW.decision_result_json IS NULL
    THEN RAISE(ABORT, 'accepted proposal requires a durable result') END;
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM order_amendments a
    JOIN orders o ON o.business_id=a.business_id AND o.id=a.order_id
    WHERE a.business_id=NEW.business_id AND a.order_id=NEW.order_id
      AND a.amendment_id=NEW.proposal_uuid
      AND a.expected_revision=NEW.expected_revision
      AND a.actor_user_id=NEW.decided_by_user_id
      AND o.revision_number=a.resulting_revision
  ) THEN RAISE(ABORT, 'proposal acceptance requires its committed amendment and revision') END;
END;
