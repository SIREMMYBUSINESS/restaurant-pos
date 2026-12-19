-- Operational hardening for the restaurant-first POS.
-- Apply after 0001_restaurant_core.sql. No hosted database is touched by CI.

CREATE TABLE pos_devices (
  id TEXT NOT NULL,
  business_id TEXT NOT NULL,
  outlet_id TEXT NOT NULL,
  staff_user_id TEXT NOT NULL,
  device_label TEXT NOT NULL,
  last_seen_at TEXT,
  revoked_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (business_id, id),
  FOREIGN KEY (business_id, outlet_id) REFERENCES outlets(business_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (business_id, staff_user_id) REFERENCES staff_users(business_id, id) ON DELETE RESTRICT
);

CREATE TABLE auth_sessions (
  id TEXT NOT NULL,
  business_id TEXT NOT NULL,
  staff_user_id TEXT NOT NULL,
  outlet_id TEXT NOT NULL,
  device_id TEXT,
  token_hash TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  PRIMARY KEY (business_id, id),
  UNIQUE (business_id, token_hash),
  FOREIGN KEY (business_id, staff_user_id) REFERENCES staff_users(business_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (business_id, outlet_id) REFERENCES outlets(business_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (business_id, device_id) REFERENCES pos_devices(business_id, id) ON DELETE RESTRICT
);
CREATE INDEX idx_auth_sessions_active ON auth_sessions(business_id, staff_user_id, expires_at)
  WHERE revoked_at IS NULL;

CREATE TABLE shifts (
  id TEXT NOT NULL,
  business_id TEXT NOT NULL,
  outlet_id TEXT NOT NULL,
  opened_by TEXT NOT NULL,
  closed_by TEXT,
  opening_cash_minor INTEGER NOT NULL DEFAULT 0 CHECK (opening_cash_minor >= 0),
  expected_cash_minor INTEGER CHECK (expected_cash_minor >= 0),
  counted_cash_minor INTEGER CHECK (counted_cash_minor >= 0),
  opened_at TEXT NOT NULL,
  closed_at TEXT,
  notes TEXT,
  PRIMARY KEY (business_id, id),
  FOREIGN KEY (business_id, outlet_id) REFERENCES outlets(business_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (business_id, opened_by) REFERENCES staff_users(business_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (business_id, closed_by) REFERENCES staff_users(business_id, id) ON DELETE RESTRICT,
  CHECK ((closed_at IS NULL AND closed_by IS NULL) OR (closed_at IS NOT NULL AND closed_by IS NOT NULL))
);
CREATE UNIQUE INDEX uq_open_shift_per_staff_outlet
  ON shifts(business_id, outlet_id, opened_by) WHERE closed_at IS NULL;

CREATE TABLE shift_orders (
  business_id TEXT NOT NULL,
  shift_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  linked_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (business_id, order_id),
  FOREIGN KEY (business_id, shift_id) REFERENCES shifts(business_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (business_id, order_id) REFERENCES orders(business_id, id) ON DELETE RESTRICT
);

CREATE TABLE kitchen_tickets (
  id TEXT NOT NULL,
  business_id TEXT NOT NULL,
  outlet_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  station TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','preparing','ready','served','cancelled')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (business_id, id),
  FOREIGN KEY (business_id, outlet_id) REFERENCES outlets(business_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (business_id, order_id) REFERENCES orders(business_id, id) ON DELETE RESTRICT
);
CREATE INDEX idx_kitchen_tickets_station_status ON kitchen_tickets(business_id, outlet_id, station, status, created_at);

CREATE TABLE kitchen_ticket_lines (
  business_id TEXT NOT NULL,
  ticket_id TEXT NOT NULL,
  order_line_id TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (business_id, ticket_id, order_line_id),
  FOREIGN KEY (business_id, ticket_id) REFERENCES kitchen_tickets(business_id, id) ON DELETE CASCADE,
  FOREIGN KEY (business_id, order_line_id) REFERENCES order_lines(business_id, id) ON DELETE RESTRICT
);

CREATE TABLE delivery_fulfilments (
  id TEXT NOT NULL,
  business_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','preparing','ready','dispatched','delivered','failed','cancelled')),
  recipient_name TEXT,
  recipient_phone TEXT,
  address_snapshot TEXT NOT NULL,
  delivery_notes TEXT,
  dispatched_at TEXT,
  delivered_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (business_id, id),
  UNIQUE (business_id, order_id),
  FOREIGN KEY (business_id, order_id) REFERENCES orders(business_id, id) ON DELETE RESTRICT
);

CREATE TABLE payment_events (
  id TEXT NOT NULL,
  business_id TEXT NOT NULL,
  payment_id TEXT NOT NULL,
  event_type TEXT NOT NULL CHECK (event_type IN ('initiated','recorded','failed','voided','refund_pending','refunded','refund_failed')),
  amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
  provider TEXT,
  provider_reference TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (business_id, id),
  FOREIGN KEY (business_id, payment_id) REFERENCES payments(business_id, id) ON DELETE RESTRICT
);
CREATE INDEX idx_payment_events_payment ON payment_events(business_id, payment_id, created_at);

CREATE TABLE payment_refunds (
  id TEXT NOT NULL,
  business_id TEXT NOT NULL,
  payment_id TEXT NOT NULL,
  amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','succeeded','failed')),
  idempotency_key TEXT NOT NULL,
  provider_reference TEXT,
  reason TEXT,
  processed_by TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  processed_at TEXT,
  PRIMARY KEY (business_id, id),
  UNIQUE (business_id, idempotency_key),
  FOREIGN KEY (business_id, payment_id) REFERENCES payments(business_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (business_id, processed_by) REFERENCES staff_users(business_id, id) ON DELETE RESTRICT
);
CREATE INDEX idx_payment_refunds_payment ON payment_refunds(business_id, payment_id, status);

CREATE TABLE sync_operations (
  id TEXT NOT NULL,
  business_id TEXT NOT NULL,
  outlet_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  operation_type TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'processing' CHECK (state IN ('processing','succeeded','rejected')),
  result_json TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  completed_at TEXT,
  PRIMARY KEY (business_id, id),
  UNIQUE (business_id, device_id, operation_id),
  FOREIGN KEY (business_id, outlet_id) REFERENCES outlets(business_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (business_id, device_id) REFERENCES pos_devices(business_id, id) ON DELETE RESTRICT
);
CREATE INDEX idx_sync_operations_device_created ON sync_operations(business_id, device_id, created_at);

CREATE TABLE receipt_issuances (
  id TEXT NOT NULL,
  business_id TEXT NOT NULL,
  outlet_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  receipt_number TEXT NOT NULL,
  receipt_kind TEXT NOT NULL DEFAULT 'sale' CHECK (receipt_kind IN ('sale','refund','void')),
  snapshot_json TEXT NOT NULL,
  issued_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (business_id, id),
  UNIQUE (business_id, outlet_id, receipt_number),
  FOREIGN KEY (business_id, outlet_id) REFERENCES outlets(business_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (business_id, order_id) REFERENCES orders(business_id, id) ON DELETE RESTRICT
);
CREATE INDEX idx_receipts_order ON receipt_issuances(business_id, order_id, issued_at);

-- Validate modifier option selections against the actual item/group association.
CREATE TRIGGER trg_order_line_modifier_group_insert
BEFORE INSERT ON order_line_modifiers
BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1
    FROM order_lines l
    JOIN modifier_options mo
      ON mo.business_id = l.business_id AND mo.id = NEW.option_id
    JOIN item_modifier_groups img
      ON img.business_id = l.business_id
     AND img.item_id = l.item_id
     AND img.modifier_group_id = mo.group_id
    WHERE l.business_id = NEW.business_id AND l.id = NEW.order_line_id
  ) THEN RAISE(ABORT, 'modifier option is not enabled for this order line item') END;
END;

CREATE TRIGGER trg_order_line_modifier_group_update
BEFORE UPDATE OF business_id, order_line_id, option_id ON order_line_modifiers
BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1
    FROM order_lines l
    JOIN modifier_options mo
      ON mo.business_id = l.business_id AND mo.id = NEW.option_id
    JOIN item_modifier_groups img
      ON img.business_id = l.business_id
     AND img.item_id = l.item_id
     AND img.modifier_group_id = mo.group_id
    WHERE l.business_id = NEW.business_id AND l.id = NEW.order_line_id
  ) THEN RAISE(ABORT, 'modifier option is not enabled for this order line item') END;
END;

-- A ticket must contain lines from its own order and outlet.
CREATE TRIGGER trg_kitchen_ticket_line_order_guard
BEFORE INSERT ON kitchen_ticket_lines
BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM kitchen_tickets t
    JOIN order_lines l ON l.business_id = t.business_id AND l.id = NEW.order_line_id
    JOIN orders o ON o.business_id = l.business_id AND o.id = l.order_id
    WHERE t.business_id = NEW.business_id
      AND t.id = NEW.ticket_id
      AND t.order_id = l.order_id
      AND t.outlet_id = o.outlet_id
  ) THEN RAISE(ABORT, 'kitchen ticket line must belong to ticket order and outlet') END;
END;

-- Shift and order must be assigned to the same outlet.
CREATE TRIGGER trg_shift_order_outlet_guard
BEFORE INSERT ON shift_orders
BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM shifts s JOIN orders o
      ON o.business_id = s.business_id AND o.outlet_id = s.outlet_id
    WHERE s.business_id = NEW.business_id
      AND s.id = NEW.shift_id
      AND o.id = NEW.order_id
  ) THEN RAISE(ABORT, 'shift and order must belong to the same outlet') END;
END;

-- A recorded payment cannot push total recorded tender above the order total.
CREATE TRIGGER trg_payment_overpayment_insert
BEFORE INSERT ON payments
WHEN NEW.status = 'recorded'
BEGIN
  SELECT CASE WHEN (
    SELECT COALESCE(SUM(p.amount_minor), 0)
    FROM payments p
    WHERE p.business_id = NEW.business_id
      AND p.order_id = NEW.order_id
      AND p.status = 'recorded'
  ) + NEW.amount_minor > (
    SELECT o.total_minor FROM orders o
    WHERE o.business_id = NEW.business_id AND o.id = NEW.order_id
  ) THEN RAISE(ABORT, 'recorded payments exceed order total') END;
END;

CREATE TRIGGER trg_payment_overpayment_update
BEFORE UPDATE OF status, amount_minor, order_id, business_id ON payments
WHEN NEW.status = 'recorded'
BEGIN
  SELECT CASE WHEN (
    SELECT COALESCE(SUM(p.amount_minor), 0)
    FROM payments p
    WHERE p.business_id = NEW.business_id
      AND p.order_id = NEW.order_id
      AND p.status = 'recorded'
      AND p.id <> OLD.id
  ) + NEW.amount_minor > (
    SELECT o.total_minor FROM orders o
    WHERE o.business_id = NEW.business_id AND o.id = NEW.order_id
  ) THEN RAISE(ABORT, 'recorded payments exceed order total') END;
END;

-- Successful refunds may not exceed the payment amount in aggregate.
CREATE TRIGGER trg_payment_refund_limit_insert
BEFORE INSERT ON payment_refunds
WHEN NEW.status = 'succeeded'
BEGIN
  SELECT CASE WHEN (
    SELECT COALESCE(SUM(r.amount_minor), 0)
    FROM payment_refunds r
    WHERE r.business_id = NEW.business_id
      AND r.payment_id = NEW.payment_id
      AND r.status = 'succeeded'
  ) + NEW.amount_minor > (
    SELECT p.amount_minor FROM payments p
    WHERE p.business_id = NEW.business_id AND p.id = NEW.payment_id
  ) THEN RAISE(ABORT, 'successful refunds exceed payment amount') END;
END;

CREATE TRIGGER trg_payment_refund_limit_update
BEFORE UPDATE OF status, amount_minor, payment_id, business_id ON payment_refunds
WHEN NEW.status = 'succeeded'
BEGIN
  SELECT CASE WHEN (
    SELECT COALESCE(SUM(r.amount_minor), 0)
    FROM payment_refunds r
    WHERE r.business_id = NEW.business_id
      AND r.payment_id = NEW.payment_id
      AND r.status = 'succeeded'
      AND r.id <> OLD.id
  ) + NEW.amount_minor > (
    SELECT p.amount_minor FROM payments p
    WHERE p.business_id = NEW.business_id AND p.id = NEW.payment_id
  ) THEN RAISE(ABORT, 'successful refunds exceed payment amount') END;
END;

-- Once any tender is recorded, order commercial contents are immutable.
CREATE TRIGGER trg_paid_order_totals_immutable
BEFORE UPDATE OF currency, subtotal_minor, tax_minor, discount_minor, total_minor ON orders
WHEN EXISTS (
  SELECT 1 FROM payments p
  WHERE p.business_id = OLD.business_id
    AND p.order_id = OLD.id
    AND p.status = 'recorded'
)
BEGIN
  SELECT RAISE(ABORT, 'order totals cannot change after recorded payment');
END;

CREATE TRIGGER trg_paid_order_line_insert_guard
BEFORE INSERT ON order_lines
WHEN EXISTS (
  SELECT 1 FROM payments p
  WHERE p.business_id = NEW.business_id
    AND p.order_id = NEW.order_id
    AND p.status = 'recorded'
)
BEGIN
  SELECT RAISE(ABORT, 'order lines cannot change after recorded payment');
END;
CREATE TRIGGER trg_paid_order_line_update_guard
BEFORE UPDATE ON order_lines
WHEN EXISTS (
  SELECT 1 FROM payments p
  JOIN order_lines l ON l.business_id = p.business_id AND l.order_id = p.order_id
  WHERE l.business_id = OLD.business_id
    AND l.id = OLD.id
    AND p.status = 'recorded'
)
BEGIN
  SELECT RAISE(ABORT, 'order lines cannot change after recorded payment');
END;
CREATE TRIGGER trg_paid_order_line_delete_guard
BEFORE DELETE ON order_lines
WHEN EXISTS (
  SELECT 1 FROM payments p
  WHERE p.business_id = OLD.business_id
    AND p.order_id = OLD.order_id
    AND p.status = 'recorded'
)
BEGIN
  SELECT RAISE(ABORT, 'order lines cannot change after recorded payment');
END;

-- Enforce arithmetic consistency on persisted order totals.
CREATE TRIGGER trg_order_total_consistency_insert
BEFORE INSERT ON orders
BEGIN
  SELECT CASE WHEN NEW.total_minor <> NEW.subtotal_minor + NEW.tax_minor - NEW.discount_minor
    THEN RAISE(ABORT, 'order total must equal subtotal plus tax less discount') END;
END;
CREATE TRIGGER trg_order_total_consistency_update
BEFORE UPDATE OF subtotal_minor, tax_minor, discount_minor, total_minor ON orders
BEGIN
  SELECT CASE WHEN NEW.total_minor <> NEW.subtotal_minor + NEW.tax_minor - NEW.discount_minor
    THEN RAISE(ABORT, 'order total must equal subtotal plus tax less discount') END;
END;

CREATE TRIGGER trg_paid_order_modifier_insert_guard
BEFORE INSERT ON order_line_modifiers
WHEN EXISTS (
  SELECT 1 FROM order_lines l
  JOIN payments p ON p.business_id = l.business_id AND p.order_id = l.order_id
  WHERE l.business_id = NEW.business_id AND l.id = NEW.order_line_id AND p.status = 'recorded'
)
BEGIN
  SELECT RAISE(ABORT, 'order modifiers cannot change after recorded payment');
END;
CREATE TRIGGER trg_paid_order_modifier_update_guard
BEFORE UPDATE ON order_line_modifiers
WHEN EXISTS (
  SELECT 1 FROM order_lines l
  JOIN payments p ON p.business_id = l.business_id AND p.order_id = l.order_id
  WHERE l.business_id = OLD.business_id AND l.id = OLD.order_line_id AND p.status = 'recorded'
)
BEGIN
  SELECT RAISE(ABORT, 'order modifiers cannot change after recorded payment');
END;
CREATE TRIGGER trg_paid_order_modifier_delete_guard
BEFORE DELETE ON order_line_modifiers
WHEN EXISTS (
  SELECT 1 FROM order_lines l
  JOIN payments p ON p.business_id = l.business_id AND p.order_id = l.order_id
  WHERE l.business_id = OLD.business_id AND l.id = OLD.order_line_id AND p.status = 'recorded'
)
BEGIN
  SELECT RAISE(ABORT, 'order modifiers cannot change after recorded payment');
END;
