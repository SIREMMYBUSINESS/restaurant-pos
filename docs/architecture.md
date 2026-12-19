# Architecture and product boundaries

## Product sequence

1. Restaurant POS: menu, modifiers, dine-in/takeaway, table tabs, order submission.
2. Payment recording and receipts, including partial payments.
3. Kitchen display and per-line preparation status.
4. Offline-first synchronization with idempotent client-generated operation IDs.
5. Cash-up, reporting, inventory and staff controls.
6. Multi-outlet operations.
7. Additional verticals through separately bounded domain modules.

## Shared platform core

Businesses, outlets, staff identities, authentication sessions, audit events and subscription entitlements are platform concepts. Restaurant tables, kitchen tickets, dining areas and menu preparation routing are restaurant-domain concepts.

Every tenant-owned row includes `business_id`. Operational rows also include `outlet_id` where relevant. API handlers must derive tenant scope from the authenticated principal, never trust a client-supplied business identifier as authorization.

## Order invariants

- An order is created in one outlet and belongs to one business.
- Order lines retain immutable item name, SKU and unit-price snapshots.
- Modifier selections are validated against the item and business on the server.
- Monetary values are integer minor units; never use floating-point arithmetic for money.
- A client-generated UUID is unique within a business and supports safe retry of offline sync.
- Payment records are separate from orders to support split and partial tender.
- An order with a captured payment cannot have its commercial contents silently rewritten; adjustments require explicit void/refund workflows and audit events.

## Security invariants

- PINs are stored only as strong salted password hashes, never plaintext.
- Authentication endpoints require rate limiting before production use.
- Every query touching tenant data is scoped by the authenticated business and, where applicable, outlet.
- Public repository contents must contain no secrets, personal data, production identifiers or customer exports.
- Payment card data is delegated to a PCI-compliant provider; this application stores provider references and payment outcomes only.

## Offline synchronization

The repository includes a browser IndexedDB order-outbox foundation with stable operation IDs, atomic multi-tab leases, bounded retry/backoff and explicit blocked states. It is not yet wired to a POS UI, sender or scheduler. The server enforces idempotency on the stable client operation ID and returns the original result for an exact duplicate request. Offline sales remain disabled until client integration, conflict handling, device-revocation behavior and end-to-end reconnect tests are complete.

## Non-goals for the foundation PR

No live payment processing, production D1 creation, Cloudflare deployment, customer data import, or production migration is included.
