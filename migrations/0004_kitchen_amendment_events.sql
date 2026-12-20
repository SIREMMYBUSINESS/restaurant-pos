-- Append-only kitchen correction events.
-- Saved-order amendments must not rewrite or delete the original kitchen ticket lines.
-- Each accepted amendment emits explicit events for KDS consumption in a later API/UI slice.

CREATE TABLE kitchen_amendment_events (
  id TEXT NOT NULL,
  business_id TEXT NOT NULL,
  outlet_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  amendment_row_id TEXT NOT NULL,
  event_index INTEGER NOT NULL CHECK (event_index >= 0),
  ticket_id TEXT,
  order_line_id TEXT,
  event_kind TEXT NOT NULL CHECK (event_kind IN (
    'line_added','line_removed','quantity_changed','modifiers_changed',
    'line_note_changed','order_details_changed'
  )),
  before_snapshot_json TEXT CHECK (before_snapshot_json IS NULL OR json_valid(before_snapshot_json)),
  after_snapshot_json TEXT CHECK (after_snapshot_json IS NULL OR json_valid(after_snapshot_json)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (business_id, id),
  UNIQUE (business_id, amendment_row_id, event_index),
  FOREIGN KEY (business_id, outlet_id) REFERENCES outlets(business_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (business_id, order_id) REFERENCES orders(business_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (business_id, amendment_row_id) REFERENCES order_amendments(business_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (business_id, ticket_id) REFERENCES kitchen_tickets(business_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (business_id, order_line_id) REFERENCES order_lines(business_id, id) ON DELETE RESTRICT,
  CHECK (
    (event_kind = 'order_details_changed' AND ticket_id IS NULL AND order_line_id IS NULL)
    OR
    (event_kind = 'line_added' AND ticket_id IS NOT NULL AND order_line_id IS NOT NULL
      AND before_snapshot_json IS NULL AND after_snapshot_json IS NOT NULL)
    OR
    (event_kind = 'line_removed' AND ticket_id IS NOT NULL AND order_line_id IS NOT NULL
      AND before_snapshot_json IS NOT NULL AND after_snapshot_json IS NULL)
    OR
    (event_kind IN ('quantity_changed','modifiers_changed','line_note_changed')
      AND ticket_id IS NOT NULL AND order_line_id IS NOT NULL
      AND before_snapshot_json IS NOT NULL AND after_snapshot_json IS NOT NULL)
  )
);
CREATE INDEX idx_kitchen_amendment_events_order
  ON kitchen_amendment_events(business_id, order_id, created_at, id);
CREATE INDEX idx_kitchen_amendment_events_ticket
  ON kitchen_amendment_events(business_id, ticket_id, created_at, id);

-- The event, ticket and line must all describe the same accepted order and outlet.
-- New lines are referenced by the event; they are deliberately NOT inserted into
-- kitchen_ticket_lines, preserving the immutable identity/history of the original ticket.
CREATE TRIGGER trg_kitchen_amendment_event_scope
BEFORE INSERT ON kitchen_amendment_events
BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM order_amendments a
    WHERE a.business_id=NEW.business_id
      AND a.id=NEW.amendment_row_id
      AND a.order_id=NEW.order_id
      AND a.outlet_id=NEW.outlet_id
  ) THEN RAISE(ABORT, 'kitchen amendment event must match its order amendment') END;

  SELECT CASE WHEN NEW.ticket_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM kitchen_tickets t
    WHERE t.business_id=NEW.business_id
      AND t.id=NEW.ticket_id
      AND t.order_id=NEW.order_id
      AND t.outlet_id=NEW.outlet_id
  ) THEN RAISE(ABORT, 'kitchen amendment event ticket must match its order and outlet') END;

  SELECT CASE WHEN NEW.order_line_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM order_lines l
    WHERE l.business_id=NEW.business_id
      AND l.id=NEW.order_line_id
      AND l.order_id=NEW.order_id
  ) THEN RAISE(ABORT, 'kitchen amendment event line must match its order') END;
END;

CREATE TRIGGER trg_kitchen_amendment_events_no_update
BEFORE UPDATE ON kitchen_amendment_events
BEGIN
  SELECT RAISE(ABORT, 'kitchen amendment events are append-only');
END;
CREATE TRIGGER trg_kitchen_amendment_events_no_delete
BEFORE DELETE ON kitchen_amendment_events
BEGIN
  SELECT RAISE(ABORT, 'kitchen amendment events are append-only');
END;
