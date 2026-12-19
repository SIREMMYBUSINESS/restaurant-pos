-- Durable idempotency ledger for local-first kitchen status events applied to cloud KDS.
CREATE TABLE kds_local_status_reconciliations (
  business_id TEXT NOT NULL,
  outlet_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  cloud_ticket_id TEXT NOT NULL,
  local_ticket_id TEXT NOT NULL,
  order_operation_id TEXT NOT NULL,
  actor_device_id TEXT NOT NULL,
  expected_version INTEGER NOT NULL CHECK (expected_version >= 1),
  from_status TEXT NOT NULL CHECK (from_status IN ('queued','preparing','ready')),
  to_status TEXT NOT NULL CHECK (to_status IN ('preparing','ready','served')),
  payload_hash TEXT NOT NULL,
  applied_at TEXT NOT NULL,
  PRIMARY KEY (business_id, outlet_id, event_id, cloud_ticket_id),
  FOREIGN KEY (business_id, outlet_id) REFERENCES outlets(business_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (business_id, cloud_ticket_id) REFERENCES kitchen_tickets(business_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (business_id, actor_device_id) REFERENCES pos_devices(business_id, id) ON DELETE RESTRICT
);
CREATE INDEX idx_kds_local_reconcile_ticket
  ON kds_local_status_reconciliations(business_id, outlet_id, cloud_ticket_id, applied_at);

CREATE TRIGGER kds_local_reconciliations_no_update
BEFORE UPDATE ON kds_local_status_reconciliations
BEGIN
  SELECT RAISE(ABORT, 'KDS reconciliation ledger rows are immutable');
END;

CREATE TRIGGER kds_local_reconciliations_no_delete
BEFORE DELETE ON kds_local_status_reconciliations
BEGIN
  SELECT RAISE(ABORT, 'KDS reconciliation ledger rows are immutable');
END;
