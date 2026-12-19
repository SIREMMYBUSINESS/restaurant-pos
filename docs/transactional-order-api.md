# Transactional order creation and offline operation replay

## Endpoint

### `POST /orders`

Requires a valid staff bearer session and a registered, non-revoked POS device. The server derives business, outlet, staff, session and device identity from that session. Client-supplied tenant/device identifiers are ignored.

Request:

```json
{
  "operation_id": "a UUID generated once by the POS and retained across retries",
  "order_type": "takeaway",
  "lines": [
    { "item_id": "menu-item-id", "quantity": 2, "modifiers": [], "notes": null }
  ]
}
```

Dine-in orders must include an outlet-owned active `dining_table_id`. Other order types must omit it. The request is intentionally limited to menu item IDs, quantities, modifier option IDs and notes. Prices, tax, currency, item snapshots and outlet settings are always loaded from the server.

## Idempotency contract

- The operation key is `(business_id, device_id, operation_id)`.
- A normalized semantic payload is SHA-256 hashed; JSON whitespace/property ordering does not affect the hash.
- The sync operation, order, lines, modifier snapshots, tax breakdown, kitchen tickets, audit event and successful result are committed in one D1 batch.
- A retry with the same key and same payload returns the stored original result with `replayed: true`.
- Reusing the key with a different payload or outlet is rejected with HTTP 409.
- Concurrent duplicate submissions race on the database unique constraint; the losing request re-reads and replays only the exact winning operation.
- The client must persist the UUID and exact semantic payload before first transmission. It must never generate a new UUID merely because a request timed out.

## Financial and kitchen behavior

- Prices and totals are integer minor units. The server recalculates item/modifier prices and tax from current outlet/catalog records.
- Tax mode, tax rates, tax labels, country/market version and registration number are snapshotted on the order/lines.
- The order is created as `submitted`; one queued kitchen ticket is created per preparation station, in the same transaction.
- A retry cannot create a second order or second set of tickets.
- This endpoint does not accept payment details. In particular, an offline mobile-money reference is not proof of settlement and is never recorded as a successful payment here.

## Cash payment endpoint

### `POST /orders/:orderId/payments/cash`

Requires the same authenticated, outlet-scoped staff session. The request must explicitly confirm `cash_collected: true`, provide a positive integer `amount_minor`, and include a stable UUID `idempotency_key`. The server accepts cash only for an already accepted order, prevents overpayment, writes a `recorded` cash payment, updates the order to `partially_paid` or `paid`, and audits the event in one database batch. Replaying the same key and amount returns the original payment; reusing the key for different facts conflicts.

Cash is the only tender treated as verified in this phase, based on the cashier's explicit confirmation of physical receipt. Mobile-money and card tenders are not recorded as successful; provider-backed settlement verification is not implemented.

## Offline client behavior

`client/offline/order-sync.ts` connects the IndexedDB outbox to the order and cash endpoints. It saves drafts locally, sends only while online, listens for reconnection, and schedules retries. It never stores bearer tokens. An order remains a local draft and is not a sale or KDS ticket until `POST /orders` returns an accepted order. Server order creation and KDS ticket creation are atomic. A cash intent is sent only after order acceptance and is recorded with its own idempotency key; a lost response safely retries both operations.

`OFFLINE_SALES_ENABLED` remains `false`: offline sales are not permitted. This repository still lacks a complete visual POS/PWA screen and user-facing conflict/auth recovery UI. KDS read/state APIs are implemented, while live event delivery and hosted D1 migration remain out of scope. Migration files remain local repository changes until separately reviewed and explicitly applied to a hosted environment.
