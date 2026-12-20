-- Preserve the exact kitchen instruction delivered when a ticket was first created.
-- Order-line projections may be corrected later; the original KDS ticket remains immutable.
ALTER TABLE order_lines ADD COLUMN cancelled_at TEXT;

ALTER TABLE kitchen_ticket_lines ADD COLUMN item_name_snapshot TEXT;
ALTER TABLE kitchen_ticket_lines ADD COLUMN notes_snapshot TEXT;
ALTER TABLE kitchen_ticket_lines ADD COLUMN preparation_station_snapshot TEXT;
ALTER TABLE kitchen_ticket_lines ADD COLUMN modifiers_snapshot_json TEXT NOT NULL DEFAULT '[]'
  CHECK (json_valid(modifiers_snapshot_json));

UPDATE kitchen_ticket_lines
SET item_name_snapshot=(SELECT item_name_snapshot FROM order_lines
    WHERE order_lines.business_id=kitchen_ticket_lines.business_id
      AND order_lines.id=kitchen_ticket_lines.order_line_id),
    notes_snapshot=(SELECT notes FROM order_lines
    WHERE order_lines.business_id=kitchen_ticket_lines.business_id
      AND order_lines.id=kitchen_ticket_lines.order_line_id),
    preparation_station_snapshot=(SELECT preparation_station FROM order_lines
    WHERE order_lines.business_id=kitchen_ticket_lines.business_id
      AND order_lines.id=kitchen_ticket_lines.order_line_id),
    modifiers_snapshot_json=COALESCE((
      SELECT json_group_array(json_object('name',option_name_snapshot,'price_delta_minor',price_delta_minor))
      FROM order_line_modifiers
      WHERE order_line_modifiers.business_id=kitchen_ticket_lines.business_id
        AND order_line_modifiers.order_line_id=kitchen_ticket_lines.order_line_id
    ),'[]');

UPDATE kitchen_ticket_lines
SET item_name_snapshot=COALESCE(item_name_snapshot,''),
    preparation_station_snapshot=COALESCE(preparation_station_snapshot,'kitchen')
WHERE item_name_snapshot IS NULL OR preparation_station_snapshot IS NULL;

CREATE TRIGGER trg_kitchen_ticket_line_snapshot_immutable
BEFORE UPDATE OF item_name_snapshot,notes_snapshot,preparation_station_snapshot,modifiers_snapshot_json
ON kitchen_ticket_lines
BEGIN
  SELECT RAISE(ABORT, 'original kitchen ticket snapshots are immutable');
END;


-- A competing payment, receipt, status transition or amendment must prevent a
-- stale amendment from writing any part of its transaction.
CREATE TRIGGER trg_order_amendment_insert_guard
BEFORE INSERT ON order_amendments
BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1 FROM orders o
    WHERE o.business_id=NEW.business_id AND o.id=NEW.order_id
      AND o.outlet_id=NEW.outlet_id AND o.revision_number=NEW.expected_revision
      AND o.status IN ('open','submitted')
  ) THEN RAISE(ABORT, 'order amendment revision or status is stale') END;
  SELECT CASE WHEN EXISTS (
    SELECT 1 FROM payments p
    WHERE p.business_id=NEW.business_id AND p.order_id=NEW.order_id AND p.status='recorded'
  ) THEN RAISE(ABORT, 'orders with recorded payments cannot be amended') END;
  SELECT CASE WHEN EXISTS (
    SELECT 1 FROM receipt_issuances r
    WHERE r.business_id=NEW.business_id AND r.outlet_id=NEW.outlet_id AND r.order_id=NEW.order_id
  ) THEN RAISE(ABORT, 'orders with issued receipts cannot be amended') END;
  SELECT CASE WHEN NEW.authorization_mode <> 'online'
    THEN RAISE(ABORT, 'saved-order amendments require online PIN authorization') END;
END;
