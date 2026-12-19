#!/usr/bin/env python3
"""Validate the initial SQLite/D1 schema and core tenant-isolation constraints."""

from pathlib import Path
import sqlite3
import sys


ROOT = Path(__file__).resolve().parents[1]
MIGRATION = ROOT / "migrations" / "0001_restaurant_core.sql"


def expect_integrity_error(connection: sqlite3.Connection, statement: str, values: tuple) -> None:
    try:
        connection.execute(statement, values)
    except sqlite3.IntegrityError:
        return
    raise AssertionError(f"Expected an integrity constraint to reject: {statement}")


def main() -> int:
    connection = sqlite3.connect(":memory:")
    connection.execute("PRAGMA foreign_keys = ON")
    connection.executescript(MIGRATION.read_text(encoding="utf-8"))

    foreign_keys_enabled = connection.execute("PRAGMA foreign_keys").fetchone()[0]
    assert foreign_keys_enabled == 1, "SQLite foreign-key enforcement is disabled"

    expected_tables = {
        "businesses", "outlets", "staff_users", "staff_outlet_access",
        "menu_categories", "menu_items", "modifier_groups", "modifier_options",
        "item_modifier_groups", "dining_tables", "orders", "order_lines",
        "order_line_modifiers", "payments", "audit_events",
    }
    actual_tables = {
        row[0]
        for row in connection.execute(
            "SELECT name FROM sqlite_master WHERE type = 'table'"
        )
    }
    missing_tables = expected_tables - actual_tables
    assert not missing_tables, f"Missing schema tables: {sorted(missing_tables)}"

    # Two tenants with independent outlets and staff.
    connection.executemany(
        "INSERT INTO businesses (id, name, slug) VALUES (?, ?, ?)",
        [("biz-a", "Business A", "business-a"), ("biz-b", "Business B", "business-b")],
    )
    connection.executemany(
        "INSERT INTO outlets (id, business_id, name, code) VALUES (?, ?, ?, ?)",
        [("out-a", "biz-a", "Outlet A", "A"), ("out-b", "biz-b", "Outlet B", "B")],
    )
    connection.executemany(
        """INSERT INTO staff_users (id, business_id, display_name, role)
           VALUES (?, ?, ?, ?)""",
        [("staff-a", "biz-a", "Staff A", "owner"), ("staff-b", "biz-b", "Staff B", "owner")],
    )
    connection.execute(
        "INSERT INTO staff_outlet_access (business_id, staff_user_id, outlet_id) VALUES (?, ?, ?)",
        ("biz-a", "staff-a", "out-a"),
    )

    # A tenant-A membership cannot point at tenant-B's outlet.
    expect_integrity_error(
        connection,
        """INSERT INTO staff_outlet_access (business_id, staff_user_id, outlet_id)
           VALUES (?, ?, ?)""",
        ("biz-a", "staff-a", "out-b"),
    )

    connection.execute(
        "INSERT INTO menu_categories (id, business_id, name) VALUES (?, ?, ?)",
        ("cat-a", "biz-a", "Food"),
    )
    connection.execute(
        """INSERT INTO menu_items (id, business_id, category_id, name, price_minor)
           VALUES (?, ?, ?, ?, ?)""",
        ("item-a", "biz-a", "cat-a", "Soup", 1250),
    )
    connection.execute(
        "INSERT INTO dining_tables (id, business_id, outlet_id, name) VALUES (?, ?, ?, ?)",
        ("table-b", "biz-b", "out-b", "Table B"),
    )

    order_sql = """INSERT INTO orders
        (id, business_id, outlet_id, client_uuid, order_number, order_type,
         dining_table_id, currency, subtotal_minor, tax_minor, total_minor, created_by)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"""
    valid_order = (
        "order-a", "biz-a", "out-a", "client-order-a", "A-001", "dine_in",
        None, "USD", 1250, 0, 1250, "staff-a",
    )
    connection.execute(order_sql, valid_order)

    # Tenant-A order cannot reference tenant-B's table.
    cross_tenant_table_order = (
        "order-a2", "biz-a", "out-a", "client-order-a2", "A-002", "dine_in",
        "table-b", "USD", 1250, 0, 1250, "staff-a",
    )
    expect_integrity_error(connection, order_sql, cross_tenant_table_order)

    # Client operation identity is unique within a business for safe retries.
    duplicate_client_order = (
        "order-a3", "biz-a", "out-a", "client-order-a", "A-003", "takeaway",
        None, "USD", 1250, 0, 1250, "staff-a",
    )
    expect_integrity_error(connection, order_sql, duplicate_client_order)

    # Monetary values must remain non-negative integer minor units.
    expect_integrity_error(
        connection,
        """INSERT INTO menu_items (id, business_id, category_id, name, price_minor)
           VALUES (?, ?, ?, ?, ?)""",
        ("item-invalid", "biz-a", "cat-a", "Invalid", -1),
    )

    violations = connection.execute("PRAGMA foreign_key_check").fetchall()
    assert not violations, f"Foreign-key violations found: {violations}"

    print("Schema validation passed: migration applies, required tables exist,")
    print("foreign keys are enabled, tenant-crossing references are rejected,")
    print("and core uniqueness/money constraints are enforced.")
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (AssertionError, sqlite3.Error, OSError) as error:
        print(f"Schema validation failed: {error}", file=sys.stderr)
        raise SystemExit(1)
