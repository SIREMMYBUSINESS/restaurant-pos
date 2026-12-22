-- Persist the manager identity and timestamp for a terminal proposal decision.
-- PIN material is deliberately never stored.
ALTER TABLE order_amendment_proposals ADD COLUMN decided_by_user_id TEXT;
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
  SELECT CASE WHEN NEW.decided_by_user_id IS NULL OR NEW.decision_at IS NULL
    THEN RAISE(ABORT, 'proposal decision requires an approver and timestamp') END;
  SELECT CASE WHEN NEW.decided_by_user_id = OLD.requester_user_id
    THEN RAISE(ABORT, 'requester cannot approve or reject their own proposal') END;
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM staff_users u
    JOIN staff_outlet_access a
      ON a.business_id=u.business_id AND a.staff_user_id=u.id AND a.outlet_id=OLD.outlet_id
    WHERE u.business_id=OLD.business_id AND u.id=NEW.decided_by_user_id
      AND u.status='active' AND u.role IN ('owner','manager')
  ) THEN RAISE(ABORT, 'proposal decision actor must be an active owner or manager at this outlet') END;
END;

CREATE TRIGGER trg_amendment_proposal_decision_immutable
BEFORE UPDATE OF decided_by_user_id,decision_at,decision_result_json ON order_amendment_proposals
WHEN OLD.decided_by_user_id IS NOT NULL OR OLD.decision_at IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'proposal decision identity is immutable');
END;
