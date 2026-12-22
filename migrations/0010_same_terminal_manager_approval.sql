-- Same-terminal approval uses the waiter's authenticated terminal session
-- plus a separately verified manager identity and fresh PIN. The manager does
-- not need to replace the waiter's bearer session or create a second device.
DROP TRIGGER IF EXISTS trg_amendment_proposal_decision_guard;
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
  SELECT CASE WHEN NEW.decided_by_device_id <> OLD.requester_device_id
    THEN RAISE(ABORT, 'same-terminal decision must use the requesting terminal') END;
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM staff_users approver
    JOIN staff_outlet_access access
      ON access.business_id=approver.business_id AND access.staff_user_id=approver.id AND access.outlet_id=OLD.outlet_id
    JOIN staff_users requester
      ON requester.business_id=OLD.business_id AND requester.id=OLD.requester_user_id
    JOIN pos_devices device
      ON device.business_id=OLD.business_id AND device.id=OLD.requester_device_id
        AND device.staff_user_id=OLD.requester_user_id AND device.outlet_id=OLD.outlet_id
    JOIN auth_sessions session
      ON session.business_id=OLD.business_id AND session.staff_user_id=OLD.requester_user_id
        AND session.device_id=OLD.requester_device_id AND session.outlet_id=OLD.outlet_id
    WHERE approver.business_id=OLD.business_id AND approver.id=NEW.decided_by_user_id
      AND approver.status='active' AND approver.role IN ('owner','manager')
      AND requester.status='active' AND requester.role IN ('waiter','cashier')
      AND device.revoked_at IS NULL AND session.revoked_at IS NULL
      AND session.expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now')
  ) THEN RAISE(ABORT, 'proposal decision requires an active owner/manager and live requester terminal session') END;
END;

DROP TRIGGER IF EXISTS trg_order_amendment_requires_live_proposal;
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
    JOIN pos_devices device
      ON device.business_id=p.business_id AND device.id=p.requester_device_id
        AND device.staff_user_id=p.requester_user_id AND device.outlet_id=p.outlet_id
    JOIN auth_sessions session
      ON session.business_id=p.business_id AND session.staff_user_id=p.requester_user_id
        AND session.device_id=p.requester_device_id AND session.outlet_id=p.outlet_id
    JOIN staff_users approver
      ON approver.business_id=NEW.business_id AND approver.id=NEW.actor_user_id
    JOIN staff_outlet_access approver_access
      ON approver_access.business_id=approver.business_id AND approver_access.staff_user_id=approver.id
        AND approver_access.outlet_id=p.outlet_id
    WHERE p.business_id=NEW.business_id AND p.order_id=NEW.order_id
      AND p.proposal_uuid=NEW.amendment_id AND p.outlet_id=NEW.outlet_id AND p.state='awaiting_manager'
      AND p.expected_revision=NEW.expected_revision
      AND p.expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now')
      AND p.requester_user_id<>NEW.actor_user_id
      AND NEW.actor_device_id=p.requester_device_id
      AND requester.status='active' AND requester.role IN ('waiter','cashier')
      AND device.revoked_at IS NULL AND session.revoked_at IS NULL
      AND session.expires_at>strftime('%Y-%m-%dT%H:%M:%fZ','now')
      AND approver.status='active' AND approver.role=NEW.actor_role AND approver.role IN ('owner','manager')
  ) THEN RAISE(ABORT, 'amendment proposal is no longer eligible for same-terminal manager approval') END;
END;
