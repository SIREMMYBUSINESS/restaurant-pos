# Schema-to-prototype integration review

## Scope and conclusion

This review compares the supplied restaurant POS HTML prototype and proposed multi-tenant schema with the repository's existing D1/SQLite foundation. The repository already uses composite `(business_id, id)` keys and composite foreign keys in many core tables; keep that stronger tenant boundary rather than replacing it with the supplied schema's globally scoped foreign keys.

Migration `0002_pos_operational_hardening.sql` extends the existing `0001_restaurant_core.sql`. It is additive and intended for local/CI application only in this PR. No hosted database is configured or touched.

## Prototype feature coverage

| Prototype capability | Existing schema support | Review / required backend work |
|---|---|---|
| Menu categories/items and price editing | `menu_categories`, `menu_items` | Supported structurally; API must scope by authenticated business and outlet availability. |
| Item modifiers | `modifier_groups`, `modifier_options`, `item_modifier_groups`, `order_line_modifiers` | New trigger rejects options not attached to the ordered item. API must still enforce min/max selections and active state. |
| Dine-in tables | `dining_tables`, `orders.dining_table_id` | Existing composite FKs prevent cross-business table references. Add API validation that dine-in requires an active table and non-dine-in orders do not use one. |
| Takeaway | `orders.order_type` | Supported. |
| Delivery | `orders.order_type` | New `delivery_fulfilments` stores recipient/address snapshots and lifecycle. Protect personal data with authorization and retention rules. |
| Send to kitchen / KDS | `order_lines.kitchen_status` | New durable `kitchen_tickets` and `kitchen_ticket_lines`; ticket/line/order/outlet consistency is guarded. API must publish only committed tickets. |
| Split / partial payments | `payments` | Existing payment rows are tenant-scoped and idempotent. New triggers prevent overpayment; payment events and refunds are append-oriented records. Provider callbacks still require signature verification and idempotent processing. |
| Receipts | None | New `receipt_issuances` persists immutable issuance snapshots and outlet-scoped receipt numbers. Fiscal receipt requirements remain market-specific and unresolved. |
| Staff PIN login | `staff_users.pin_hash` | New `auth_sessions` and `pos_devices` persist hashed session-token identity and device revocation. PIN hashing parameters, throttling, lockout and session-token generation remain application/KV responsibilities. |
| Shifts / cash-up | None | New `shifts` and `shift_orders`; a partial unique index permits one open shift per staff member per outlet. |
| Offline retry | `orders.client_uuid` unique per business | New `sync_operations` binds operation IDs to business, outlet and registered device. API must compare payload hashes, replay stored results, reject key reuse with a different payload, and expire/revoke devices. |
| Menu editor | `menu_categories`, `menu_items`, modifiers | Persistence is supported; prototype currently uses browser localStorage only. Add role authorization, validation and audit events in API. |
| Inventory | No stock ledger | Deliberately deferred to a separate inventory design: stock balances, movement ledger, recipe/BOM consumption, waste, transfers and count adjustments need explicit semantics before decrement-on-sale. |

## Material issues in the supplied schema

1. **Cross-tenant references:** simple FKs such as `orders.outlet_id -> outlets.id`, `items.category_id -> categories.id`, and `order_lines.item_id -> items.id` do not prove same-business ownership. Use composite unique/primary keys and composite FKs everywhere tenant-owned records relate.
2. **Modifier graph:** the supplied mapping does not include `business_id` and does not prove that a modifier's group is enabled for the item. Composite tenant FKs plus the new order-line modifier trigger close the database-level gap.
3. **Global order UUID:** a global `client_uuid UNIQUE` is unnecessarily broad. Use `UNIQUE(business_id, client_uuid)`; the existing core already does this.
4. **Payment correctness:** multiple payment rows alone do not prevent overpayment, double callback processing, or excessive refunds. Payment idempotency, overpayment guards, event history, refund idempotency and provider verification are required.
5. **Historical integrity:** retain item/option name and price snapshots. Do not cascade-delete paid commercial history. The new triggers prevent editing order lines or totals after recorded tender; refund/void is a separate workflow.
6. **Money and tax:** use integer minor units and explicit currency snapshots. Never use floating point. The prototype hardcodes 10% tax; the supplied schema hardcodes no jurisdiction model. Tax calculation, rounding, inclusive/exclusive pricing, exemptions and fiscal receipt rules must be selected for the launch market before implementation.
7. **Offline correctness:** a unique client order UUID is not a complete sync protocol. Persist device-scoped operation IDs, payload hashes and original results; make processing transactional and idempotent.
8. **Authentication:** PIN hashes alone do not model sessions, outlet/device binding, revocation or throttling. Session secrets must never be stored raw; store only cryptographic token hashes.
9. **Operational persistence:** the prototype's kitchen tickets, payment counters and cart are in JavaScript memory; only menu edits use localStorage. None of those runtime objects is durable or multi-device.
10. **Authorization:** database FKs do not replace tenant scoping. Every API query and mutation must derive business/outlet from the authenticated session, never trust client-supplied tenant IDs.

## Additive migration contents

- Registered POS devices and revocable, hashed-token authentication sessions.
- Cash shifts and explicit order-to-shift assignment.
- Durable kitchen tickets and ticket lines.
- Delivery fulfilment snapshots and lifecycle.
- Payment event history and idempotent partial refunds.
- Device-scoped offline operation ledger.
- Immutable receipt issuance snapshots.
- Database guards for item/modifier compatibility, ticket/order/outlet consistency, shift/outlet consistency, overpayment, refund ceilings and paid-order immutability.

The migration does not create payment-provider integrations, tax/fiscal policy, inventory accounting, customer/loyalty/CRM tables, or production credentials.

## Implementation sequence

1. **Schema gate:** apply 0001 + 0002 to in-memory SQLite in CI; exercise tenant-crossing, modifier, payment, refund, shift and kitchen invariants.
2. **Auth/device API:** PIN verification with a modern salted password hash, rate limiting, session-token hashing, outlet authorization and device revocation.
3. **Catalog API:** business-scoped category/item/modifier reads and manager-only writes; validate modifier min/max and active status server-side.
4. **Order API:** transactional order/line/modifier creation, server-side pricing/tax, immutable snapshots, client operation idempotency and safe replay.
5. **Kitchen API:** commit order and tickets atomically; expose outlet/station-scoped KDS state and audited status transitions.
6. **Payments:** provider adapter and verified callbacks; record tender idempotently; enforce remaining balance; implement refund/void authorization and audit. No raw card data.
7. **Receipts and shifts:** issue durable receipt snapshots, shift open/close and cash reconciliation.
8. **Delivery and inventory:** delivery workflow first; inventory ledger only after stock/recipe semantics are agreed.
9. **Offline PWA:** IndexedDB outbox, retry/backoff, conflict policy, device revocation and replay tests before enabling offline sales.
10. **Localization and fiscal compliance:** choose launch country, currency, tax regime, rounding and payment/mobile-money providers before market-specific behavior.

## Explicitly unverified / deferred

- This PR's SQLite tests do not prove Cloudflare D1 production behavior or concurrency semantics.
- API-level tenant scoping, rate limiting, PIN hashing, payment-provider signature checks and transactional workflows are not implemented by this migration.
- No country-specific tax, fiscal receipt, currency exponent or mobile-money provider decision has been made.
- No hosted D1 database, migration, deployment, provider activation or production change is included.


## Follow-up ledger review (migration 0003)

A second pass identified mutation paths that ordinary insert-path validation did not cover. Migration `0003_pos_ledger_immutability.sql` closes these paths:

- Recorded payment amount, currency, tender method, order association and idempotency identity cannot be rewritten or deleted. Corrections must use explicit void/refund flows.
- Payment events, issued receipt snapshots and audit events are append-only.
- Refunds may move only from pending to succeeded or failed; terminal refund rows cannot be rewritten.
- Sync operation identity and payload hash are immutable; the state can complete only once from processing to succeeded/rejected, and ledger rows cannot be deleted.
- Shift/order and kitchen-ticket/line consistency is checked on updates as well as inserts.

The validator now tests representative rejected updates/deletes and a valid pending-to-succeeded refund transition. This remains SQLite-level evidence, not proof of D1 concurrency behavior or complete API-level payment safety.
