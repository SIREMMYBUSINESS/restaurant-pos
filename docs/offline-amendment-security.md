# Saved-order amendment security and server contract

Status: schema/design foundation. This document is not a claim that offline authorization or the amendment endpoint is enabled.

## Existing security facts

- Staff PINs are 6–12 digits and are verified server-side with PBKDF2-HMAC-SHA-256 (600,000 iterations).
- Online sessions are bearer-token sessions bound to a newly registered POS device, expire after 12 hours, and are rejected when the device is revoked.
- Login lockout is currently server-side: five failures in the 15-minute window trigger a 15-minute lock.
- The current login response does not provision an offline verifier, a device credential, a revocation epoch, or a durable offline lockout record.
- The current native secure-storage adapter is not an offline PIN enrollment protocol. Do not put a PIN, `pin_hash`, or reusable verifier in IndexedDB or ordinary browser storage.

## Offline authorization protocol — required before enabling it

The implementation must use a device-bound asymmetric credential, not a copy of the server PIN hash.

1. An owner/manager must be online and authenticated to enroll a device credential. The server creates an enrollment record bound to business, outlet, device, and staff identity, with an explicit expiry and revocation state.
2. The native layer must generate and retain a device private key using Android Keystore / iOS Keychain-backed facilities. The private key must not be exported to IndexedDB, localStorage, or application logs. The server stores only the corresponding public key and enrollment metadata.
3. A local PIN unlock must be verified by a native implementation with persistent failure count, lockout deadline, and monotonic assertion counter. The PIN must never be returned to JavaScript or persisted. A web-only/PWA context without the native secure credential provider must fail closed for offline manager authorization.
4. Successful local unlock produces a signed, one-use authorization assertion bound to the exact amendment UUID, order ID, expected revision, payload hash, staff identity, device identity, and timestamp/counter. Reusing an assertion for another amendment or payload must fail.
5. On reconnect, the server verifies signature, enrollment expiry/revocation, current staff status and current owner/manager role, device/outlet/business scope, assertion counter monotonicity, amendment idempotency, and expected order revision.
6. The server is authoritative for revocation and role changes. A revoked, expired, unknown, or unverifiable credential is rejected. No offline authorization can override a server-side revocation once connectivity returns.
7. Native lockout state must be tamper-resistant and persistent across app restarts. The server also records synchronized failure/lockout state, but a server-side counter alone cannot enforce lockout while disconnected.

No offline credential enrollment or verifier implementation is included in this migration. Native plugin capabilities must be verified before implementation; do not simulate hardware-backed key custody with ordinary JavaScript storage.

## Amendment ledger and projection

Migration `0003_saved_order_amendments.sql` adds:

- `orders.revision_number`, initialized to revision 1 for existing orders.
- `order_amendments`, a separate append-only ledger with immutable before/after/pricing snapshots, stable amendment UUID, expected/resulting revision, actor/device, authorization mode, reason, and canonical payload hash.
- Database triggers rejecting amendment update/delete and non-contiguous revision increments.

The current order tables remain a projection for operational reads. A future endpoint must atomically append the amendment ledger record and advance the projection revision. The endpoint must never rewrite payment rows, payment events, receipt snapshots, or prior amendment rows.

## Required server acceptance endpoint behavior

Proposed route: `POST /orders/:orderId/amendments`.

- Require an authenticated, non-revoked device session; role must currently be owner or manager.
- Require stable UUID `amendment_id`, positive `expected_revision`, bounded reason, complete replacement order payload, and an authorization assertion for offline-origin amendments.
- Hash the normalized semantic payload. Same amendment UUID + same payload returns the original accepted result; same UUID + different payload returns 409.
- Check business/outlet/order/device scope and current revision under a transaction. A stale revision returns 409 with the current revision; never silently rebase.
- Reject paid, voided, or otherwise closed orders. Reject any order with recorded payments or an issued sale receipt until a separately specified financial correction/refund workflow exists.
- Reload active menu items, outlet settings, modifier groups/options and dining table from D1. Revalidate all modifier cardinalities and item/group associations. Ignore client totals and recompute subtotal, service charge, VAT, and total with the existing `calculateOrderTax` rules.
- Build immutable before/after/pricing snapshots; insert the ledger row; update order/order-line/modifier/tax/KDS projection; append audit event; and advance revision in one atomic D1 batch.
- Do not send amendments for paid/voided orders. Failed auth, validation, scope, receipt/payment guard, and revision conflicts are terminal/manual-review outcomes, not blind retries.

## Scope of this PR

This is a schema and protocol foundation only. It does not add the route, a native credential provider, PIN enrollment UI, outbox scheduler integration, or production migration execution. Those pieces must be implemented and tested in follow-up isolated changes before saved-order corrections are enabled.
