-- Close update/delete paths left open by the initial operational hardening.
-- Ledger and receipt records are append-only; state changes use explicit transitions.

CREATE TRIGGER trg_shift_order_outlet_update_guard
BEFORE UPDATE OF business_id, shift_id, order_id ON shift_orders
BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM shifts s JOIN orders o
      ON o.business_id = s.business_id AND o.outlet_id = s.outlet_id
    WHERE s.business_id = NEW.business_id
      AND s.id = NEW.shift_id
      AND o.id = NEW.order_id
  ) THEN RAISE(ABORT, 'shift and order must belong to the same outlet') END;
END;

CREATE TRIGGER trg_kitchen_ticket_line_order_update_guard
BEFORE UPDATE OF business_id, ticket_id, order_line_id, quantity ON kitchen_ticket_lines
BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM kitchen_tickets t
    JOIN order_lines l ON l.business_id = t.business_id AND l.id = NEW.order_line_id
    JOIN orders o ON o.business_id = l.business_id AND o.id = l.order_id
    WHERE t.business_id = NEW.business_id
      AND t.id = NEW.ticket_id
      AND t.order_id = l.order_id
      AND t.outlet_id = o.outlet_id
      AND NEW.quantity > 0
  ) THEN RAISE(ABORT, 'kitchen ticket line must belong to ticket order and outlet') END;
END;

-- A recorded payment is a financial fact. Correct it with a compensating
-- void/refund event; never rewrite or delete its amount, tender or identity.
CREATE TRIGGER trg_recorded_payment_financial_fields_immutable
BEFORE UPDATE OF business_id, id, order_id, amount_minor, currency, method,
                 idempotency_key, received_by ON payments
WHEN OLD.status = 'recorded'
BEGIN
  SELECT RAISE(ABORT, 'recorded payment financial fields are immutable');
END;

CREATE TRIGGER trg_recorded_payment_delete_guard
BEFORE DELETE ON payments
WHEN OLD.status = 'recorded'
BEGIN
  SELECT RAISE(ABORT, 'recorded payments cannot be deleted');
END;

CREATE TRIGGER trg_payment_event_no_update
BEFORE UPDATE ON payment_events
BEGIN
  SELECT RAISE(ABORT, 'payment events are append-only');
END;
CREATE TRIGGER trg_payment_event_no_delete
BEFORE DELETE ON payment_events
BEGIN
  SELECT RAISE(ABORT, 'payment events are append-only');
END;

CREATE TRIGGER trg_receipt_issuance_no_update
BEFORE UPDATE ON receipt_issuances
BEGIN
  SELECT RAISE(ABORT, 'issued receipt snapshots are immutable');
END;
CREATE TRIGGER trg_receipt_issuance_no_delete
BEFORE DELETE ON receipt_issuances
BEGIN
  SELECT RAISE(ABORT, 'issued receipt snapshots are immutable');
END;

CREATE TRIGGER trg_audit_event_no_update
BEFORE UPDATE ON audit_events
BEGIN
  SELECT RAISE(ABORT, 'audit events are append-only');
END;
CREATE TRIGGER trg_audit_event_no_delete
BEFORE DELETE ON audit_events
BEGIN
  SELECT RAISE(ABORT, 'audit events are append-only');
END;

-- Refunds can progress from pending to a terminal result exactly once.
CREATE TRIGGER trg_refund_terminal_immutable
BEFORE UPDATE ON payment_refunds
WHEN OLD.status IN ('succeeded','failed')
BEGIN
  SELECT RAISE(ABORT, 'terminal refund records are immutable');
END;
CREATE TRIGGER trg_refund_state_transition
BEFORE UPDATE OF status ON payment_refunds
WHEN NOT (OLD.status = 'pending' AND NEW.status IN ('succeeded','failed'))
BEGIN
  SELECT RAISE(ABORT, 'refund state transition is not permitted');
END;

-- A sync operation's identity and payload are fixed at first receipt.
CREATE TRIGGER trg_sync_operation_identity_immutable
BEFORE UPDATE OF id, business_id, outlet_id, device_id, operation_id,
                 operation_type, payload_hash, created_at ON sync_operations
BEGIN
  SELECT RAISE(ABORT, 'sync operation identity and payload are immutable');
END;
CREATE TRIGGER trg_sync_operation_state_transition
BEFORE UPDATE OF state ON sync_operations
WHEN NOT (OLD.state = 'processing' AND NEW.state IN ('succeeded','rejected'))
BEGIN
  SELECT RAISE(ABORT, 'sync operation state transition is not permitted');
END;
CREATE TRIGGER trg_sync_operation_no_delete
BEFORE DELETE ON sync_operations
BEGIN
  SELECT RAISE(ABORT, 'sync operation ledger is append-only');
END;
