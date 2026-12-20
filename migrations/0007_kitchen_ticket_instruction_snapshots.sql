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
