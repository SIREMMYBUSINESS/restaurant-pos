# Saved-order amendment outbox (foundation)

This slice adds a separate IndexedDB database for durable, device-scoped saved-order amendments. It does not change accepted orders, payment rows, receipts, or inventory.

## Invariants
- The existing 6–12 digit staff PIN remains the only staff credential.
- Only owner/manager-authorized amendments may enter the queue.
- Every amendment carries an expected order revision and stable amendment UUID.
- Queue entries are scoped to business, outlet, and paired device; changed-payload reuse of an amendment ID is rejected.
- Lease tokens fence stale workers. A local amendment remains pending until a server response explicitly accepts it.
- Network failures can be retried; validation, authentication, and revision conflicts require manual review.
- Local subtotal, tax, service charge, and total are never trusted by the server.

## Remaining integration
This is persistence and lease infrastructure only. It is not yet wired into the waiter UI or sync scheduler, and this slice exposes no server endpoint.

A native offline PIN verifier is intentionally not fabricated: current login returns a session but does not provision a device-bound offline verifier, expiry, or revocation epoch. Do not cache the PIN, pin_hash, or a reusable verifier in IndexedDB. The follow-up must define owner/manager-authorized enrollment, store verifier material only through native Keychain/Android Keystore, enforce persistent lockout, and fail closed when device credentials are absent, expired, or revoked.

The server amendment endpoint must use a separate append-only ledger; authenticate the current device session; require owner/manager role; validate expected revision and idempotency; reload active catalog/modifiers; and recompute tax, service charge, and totals server-side. Reject paid/voided orders and any change that would invalidate recorded payments or issued receipts. Never rewrite immutable payment/receipt facts or accepted order history. Represent accepted revisions as amendment snapshots/events plus a current-order projection.
