# Transactional saved-order amendment API

## Request

`POST /orders/:orderId/amendments` requires the authenticated, device-bound POS bearer session and a fresh 6–12 digit PIN belonging to the current active owner/manager. The request contains:

- `amendment_id`: stable UUID idempotency key.
- `expected_revision`: current `orders.revision_number`.
- `pin` and a required 1–500 character `reason`.
- Complete desired active line set. Existing lines include `line_id`; new lines omit it. A line's item cannot be swapped in place: represent a swap as removal plus addition.
- Optional order type, table assignment and order notes.

The server resolves current catalog items and modifier associations, reprices from current catalog prices, and recalculates tax/service charge using current outlet configuration. Client-supplied prices and totals are never accepted.

## Transaction and safety

The server verifies the PIN on every request before replay handling. It checks business/outlet scope, expected revision, current order status, recorded payments and receipt issuance. A unique `(business, order, resulting_revision)` ledger constraint prevents two concurrent corrections from both advancing the same revision. The ledger insert guard also rejects a stale revision, paid/voided order, recorded payment, receipt, or non-online authorization inside the database transaction.

The same D1 batch writes the idempotency record, immutable amendment ledger, order-line projection, current modifier rows, tax breakdown, order totals/revision, kitchen amendment events, and audit event. Any SQL constraint failure rolls the entire batch back. Exact retries replay the stored result; reuse of an amendment ID with a different payload is rejected.

Offline PIN authorization is not implemented or enabled.

## Kitchen history

Migration `0007_kitchen_ticket_instruction_snapshots.sql` snapshots the original kitchen instruction, including item name, notes, station and modifiers, on each original ticket line. KDS reads those immutable snapshots rather than mutable order-line projections. Corrections therefore remain deltas:
- Removed lines emit `line_removed` and are presented as **CANCELLED**.
- Quantity, modifier and preparation-note changes emit before/after correction events.
- New lines receive a new station ticket and emit `line_added` / **ADDED**.
- Order detail changes emit `order_details_changed` / **ORDER UPDATED**.

Original ticket-line rows and their snapshots are not rewritten. The KDS event feed includes amendment time and the responsible staff identity/role and PIN authorization time.

## Explicit limits

This API does not amend orders with any recorded payment or issued receipt. It does not support changing an existing line's menu item in place; use remove + add. The kitchen client now renders accepted cloud tickets and their correction feed alongside local kitchen drafts. Client-side waiter amendment submission remains a follow-up integration slice. Apply migrations only through the separately approved deployment process; CI uses isolated in-memory SQLite.