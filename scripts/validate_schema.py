#!/usr/bin/env python3
"""Apply all D1 migrations in memory and test core POS integrity constraints."""

from pathlib import Path
import sqlite3
import sys

ROOT = Path(__file__).resolve().parents[1]
MIGRATIONS = sorted((ROOT / "migrations").glob("*.sql"))


def expect_integrity_error(connection: sqlite3.Connection, statement: str, values: tuple = ()) -> None:
    try:
        connection.execute(statement, values)
    except sqlite3.IntegrityError:
        return
    raise AssertionError(f"Expected an integrity constraint to reject: {statement}")


def main() -> int:
    connection = sqlite3.connect(":memory:")
    connection.execute("PRAGMA foreign_keys = ON")
    assert MIGRATIONS, "No SQL migrations found"
    for migration in MIGRATIONS:
        connection.executescript(migration.read_text(encoding="utf-8"))

    assert connection.execute("PRAGMA foreign_keys").fetchone()[0] == 1
    expected_tables = {
        "businesses", "outlets", "staff_users", "staff_outlet_access",
        "menu_categories", "menu_items", "modifier_groups", "modifier_options",
        "item_modifier_groups", "dining_tables", "orders", "order_lines",
        "order_line_modifiers", "payments", "audit_events", "pos_devices",
        "auth_sessions", "shifts", "shift_orders", "kitchen_tickets",
        "kitchen_ticket_lines", "delivery_fulfilments", "payment_events",
        "payment_refunds", "sync_operations", "receipt_issuances",
    }
    actual = {row[0] for row in connection.execute(
        "SELECT name FROM sqlite_master WHERE type='table'"
    )}
    assert expected_tables <= actual, f"Missing tables: {sorted(expected_tables - actual)}"

    connection.executemany(
        "INSERT INTO businesses (id,name,slug) VALUES (?,?,?)",
        [("biz-a","Business A","business-a"),("biz-b","Business B","business-b")],
    )
    connection.executemany(
        "INSERT INTO outlets (id,business_id,name,code) VALUES (?,?,?,?)",
        [("out-a","biz-a","Outlet A","A"),("out-a2","biz-a","Outlet A2","A2"),("out-b","biz-b","Outlet B","B")],
    )
    connection.executemany(
        "INSERT INTO staff_users (id,business_id,display_name,role) VALUES (?,?,?,?)",
        [("staff-a","biz-a","Staff A","owner"),("staff-c","biz-a","Staff C","manager"),("staff-b","biz-b","Staff B","owner")],
    )
    connection.execute(
        "INSERT INTO staff_outlet_access (business_id,staff_user_id,outlet_id) VALUES (?,?,?)",
        ("biz-a","staff-a","out-a"),
    )
    expect_integrity_error(connection,
        "INSERT INTO staff_outlet_access (business_id,staff_user_id,outlet_id) VALUES (?,?,?)",
        ("biz-a","staff-a","out-b"))

    connection.execute(
        "INSERT INTO menu_categories (id,business_id,name) VALUES (?,?,?)",
        ("cat-a","biz-a","Food"))
    connection.execute(
        """INSERT INTO menu_items (id,business_id,category_id,name,price_minor)
           VALUES (?,?,?,?,?)""", ("item-a","biz-a","cat-a","Soup",1000))
    connection.execute(
        "INSERT INTO modifier_groups (id,business_id,name,min_select,max_select) VALUES (?,?,?,?,?)",
        ("group-a","biz-a","Extras",0,2))
    connection.execute(
        "INSERT INTO modifier_options (id,business_id,group_id,name,price_delta_minor) VALUES (?,?,?,?,?)",
        ("option-a","biz-a","group-a","Cheese",100))
    connection.execute(
        "INSERT INTO item_modifier_groups (business_id,item_id,modifier_group_id) VALUES (?,?,?)",
        ("biz-a","item-a","group-a"))
    connection.execute(
        "INSERT INTO dining_tables (id,business_id,outlet_id,name) VALUES (?,?,?,?)",
        ("table-b","biz-b","out-b","Table B"))

    order_sql = """INSERT INTO orders
      (id,business_id,outlet_id,client_uuid,order_number,order_type,dining_table_id,
       currency,subtotal_minor,tax_minor,discount_minor,total_minor,created_by)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)"""
    order_a = ("order-a","biz-a","out-a","client-a","A-001","dine_in",None,
               "USD",1000,0,0,1000,"staff-a")
    connection.execute(order_sql, order_a)
    expect_integrity_error(connection, order_sql,
      ("order-cross","biz-a","out-a","client-cross","A-002","dine_in","table-b",
       "USD",1000,0,0,1000,"staff-a"))
    expect_integrity_error(connection, order_sql,
      ("order-bad-total","biz-a","out-a","client-bad","A-003","takeaway",None,
       "USD",1000,0,0,999,"staff-a"))

    connection.execute(
      """INSERT INTO order_lines
         (id,business_id,order_id,item_id,item_name_snapshot,quantity,unit_price_minor,line_total_minor)
         VALUES (?,?,?,?,?,?,?,?)""",
      ("line-a","biz-a","order-a","item-a","Soup",1,1000,1000))
    connection.execute(
      """INSERT INTO order_line_modifiers
         (id,business_id,order_line_id,option_id,option_name_snapshot,price_delta_minor)
         VALUES (?,?,?,?,?,?)""",
      ("line-mod-a","biz-a","line-a","option-a","Cheese",100))

    # A valid modifier group belonging to the business but not attached to this item is rejected.
    connection.execute(
      "INSERT INTO modifier_groups (id,business_id,name) VALUES (?,?,?)",
      ("group-unlinked","biz-a","Unlinked"))
    connection.execute(
      "INSERT INTO modifier_options (id,business_id,group_id,name) VALUES (?,?,?,?)",
      ("option-unlinked","biz-a","group-unlinked","Unlinked option"))
    expect_integrity_error(connection,
      """INSERT INTO order_line_modifiers
         (id,business_id,order_line_id,option_id,option_name_snapshot)
         VALUES (?,?,?,?,?)""",
      ("line-mod-bad","biz-a","line-a","option-unlinked","Unlinked option"))

    # Outlet-bound device, session and offline operation.
    connection.execute(
      """INSERT INTO pos_devices (id,business_id,outlet_id,staff_user_id,device_label)
         VALUES (?,?,?,?,?)""", ("device-a","biz-a","out-a","staff-a","Register 1"))
    connection.execute(
      """INSERT INTO auth_sessions
         (id,business_id,staff_user_id,outlet_id,device_id,token_hash,expires_at)
         VALUES (?,?,?,?,?,?,?)""",
      ("session-a","biz-a","staff-a","out-a","device-a","hash-only","2099-01-01T00:00:00Z"))
    connection.execute(
      """INSERT INTO sync_operations
         (id,business_id,outlet_id,device_id,operation_id,operation_type,payload_hash)
         VALUES (?,?,?,?,?,?,?)""",
      ("sync-a","biz-a","out-a","device-a","op-a","create_order","payload-hash"))
    expect_integrity_error(connection,
      """INSERT INTO sync_operations
         (id,business_id,outlet_id,device_id,operation_id,operation_type,payload_hash)
         VALUES (?,?,?,?,?,?,?)""",
      ("sync-duplicate","biz-a","out-a","device-a","op-a","create_order","payload-hash"))

    # Shift/outlet binding and kitchen ticket/line/order binding.
    connection.execute(
      """INSERT INTO shifts (id,business_id,outlet_id,opened_by,opening_cash_minor,opened_at)
         VALUES (?,?,?,?,?,?)""", ("shift-a","biz-a","out-a","staff-a",5000,"2026-01-01T08:00:00Z"))
    connection.execute(
      """INSERT INTO shift_orders (business_id,shift_id,order_id) VALUES (?,?,?)""",
      ("biz-a","shift-a","order-a"))
    connection.execute(
      """INSERT INTO kitchen_tickets (id,business_id,outlet_id,order_id,station)
         VALUES (?,?,?,?,?)""", ("ticket-a","biz-a","out-a","order-a","kitchen"))
    connection.execute(
      """INSERT INTO kitchen_ticket_lines (business_id,ticket_id,order_line_id,quantity)
         VALUES (?,?,?,?)""", ("biz-a","ticket-a","line-a",1))
    expect_integrity_error(connection,
      """INSERT INTO kitchen_ticket_lines (business_id,ticket_id,order_line_id,quantity)
         VALUES (?,?,?,?)""", ("biz-a","ticket-a","line-a",0))

    # Delivery and receipt snapshots are persisted against the same tenant order.
    connection.execute(
      """INSERT INTO delivery_fulfilments
         (id,business_id,order_id,address_snapshot) VALUES (?,?,?,?)""",
      ("delivery-a","biz-a","order-a","Address snapshot"))
    connection.execute(
      """INSERT INTO receipt_issuances
         (id,business_id,outlet_id,order_id,receipt_number,snapshot_json)
         VALUES (?,?,?,?,?,?)""",
      ("receipt-a","biz-a","out-a","order-a","A-0001",'{"total_minor":1000}'))

    # A recorded payment may not overpay the order; retries use a unique key.
    connection.execute(
      """INSERT INTO payments
         (id,business_id,order_id,amount_minor,currency,method,status,idempotency_key,received_by)
         VALUES (?,?,?,?,?,?,?,?,?)""",
      ("payment-a","biz-a","order-a",700,"USD","cash","recorded","pay-a","staff-a"))
    expect_integrity_error(connection,
      """INSERT INTO payments
         (id,business_id,order_id,amount_minor,currency,method,status,idempotency_key,received_by)
         VALUES (?,?,?,?,?,?,?,?,?)""",
      ("payment-over","biz-a","order-a",400,"USD","cash","recorded","pay-over","staff-a"))
    connection.execute(
      """INSERT INTO payment_events
         (id,business_id,payment_id,event_type,amount_minor)
         VALUES (?,?,?,?,?)""", ("event-a","biz-a","payment-a","recorded",700))
    connection.execute(
      """INSERT INTO payment_refunds
         (id,business_id,payment_id,amount_minor,status,idempotency_key,processed_by)
         VALUES (?,?,?,?,?,?,?)""",
      ("refund-a","biz-a","payment-a",600,"succeeded","refund-a","staff-a"))
    expect_integrity_error(connection,
      """INSERT INTO payment_refunds
         (id,business_id,payment_id,amount_minor,status,idempotency_key,processed_by)
         VALUES (?,?,?,?,?,?,?)""",
      ("refund-over","biz-a","payment-a",200,"succeeded","refund-over","staff-a"))

    # Paid commercial records and totals cannot be silently rewritten.
    expect_integrity_error(connection,
      "UPDATE orders SET total_minor=900, subtotal_minor=900 WHERE business_id='biz-a' AND id='order-a'")
    expect_integrity_error(connection,
      """INSERT INTO order_lines
         (id,business_id,order_id,item_id,item_name_snapshot,quantity,unit_price_minor,line_total_minor)
         VALUES (?,?,?,?,?,?,?,?)""",
      ("line-late","biz-a","order-a","item-a","Soup",1,1000,1000))

    # One active shift per staff member/outlet.
    expect_integrity_error(connection,
      """INSERT INTO shifts (id,business_id,outlet_id,opened_by,opening_cash_minor,opened_at)
         VALUES (?,?,?,?,?,?)""",
      ("shift-duplicate","biz-a","out-a","staff-a",0,"2026-01-01T09:00:00Z"))

    # Ledger facts, receipts, audit history and sync identity cannot be rewritten.
    expect_integrity_error(connection,
      "UPDATE payments SET amount_minor=650 WHERE business_id='biz-a' AND id='payment-a'")
    expect_integrity_error(connection,
      "DELETE FROM payments WHERE business_id='biz-a' AND id='payment-a'")
    expect_integrity_error(connection,
      "UPDATE payment_events SET amount_minor=650 WHERE business_id='biz-a' AND id='event-a'")
    expect_integrity_error(connection,
      "DELETE FROM payment_events WHERE business_id='biz-a' AND id='event-a'")
    expect_integrity_error(connection,
      "UPDATE receipt_issuances SET snapshot_json='{}' WHERE business_id='biz-a' AND id='receipt-a'")
    expect_integrity_error(connection,
      "DELETE FROM receipt_issuances WHERE business_id='biz-a' AND id='receipt-a'")

    # Refund processing is a one-way pending -> terminal transition.
    connection.execute(
      """INSERT INTO payment_refunds
         (id,business_id,payment_id,amount_minor,status,idempotency_key,processed_by)
         VALUES (?,?,?,?,?,?,?)""",
      ("refund-pending","biz-a","payment-a",50,"pending","refund-pending","staff-a"))
    connection.execute(
      "UPDATE payment_refunds SET status='succeeded', processed_at='2026-01-01T10:00:00Z' "
      "WHERE business_id='biz-a' AND id='refund-pending'")
    expect_integrity_error(connection,
      "UPDATE payment_refunds SET status='failed' WHERE business_id='biz-a' AND id='refund-pending'")

    # A sync operation may complete once, but its identity and payload never change.
    connection.execute(
      "UPDATE sync_operations SET state='succeeded', result_json='{}', "
      "completed_at='2026-01-01T10:00:00Z' WHERE business_id='biz-a' AND id='sync-a'")
    expect_integrity_error(connection,
      "UPDATE sync_operations SET payload_hash='different' WHERE business_id='biz-a' AND id='sync-a'")
    expect_integrity_error(connection,
      "DELETE FROM sync_operations WHERE business_id='biz-a' AND id='sync-a'")

    # Relationship guards also apply to UPDATE, not only INSERT.
    connection.execute(
      """INSERT INTO shifts (id,business_id,outlet_id,opened_by,opening_cash_minor,opened_at)
         VALUES (?,?,?,?,?,?)""",
      ("shift-other","biz-a","out-a2","staff-c",0,"2026-01-01T09:00:00Z"))
    expect_integrity_error(connection,
      "UPDATE shift_orders SET shift_id='shift-other' WHERE business_id='biz-a' AND order_id='order-a'")

    violations = connection.execute("PRAGMA foreign_key_check").fetchall()
    assert not violations, f"Foreign-key violations: {violations}"
    print(f"Schema validation passed: {len(MIGRATIONS)} migrations applied; tenant, modifier,")
    print("device/session, shift, KDS, delivery, receipt, payment/refund, ledger immutability and paid-order guards passed.")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (AssertionError, sqlite3.Error, OSError) as error:
        print(f"Schema validation failed: {error}", file=sys.stderr)
        raise SystemExit(1)
