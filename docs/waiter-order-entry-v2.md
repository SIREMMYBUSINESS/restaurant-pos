# Waiter order-entry v2 — implementation boundary

This branch adds a pure cart domain model and a saved-order correction authorization contract.

## Cart domain
- Add menu items and validate modifier group cardinality from the outlet catalog.
- Edit quantities, remove lines, add line notes and change order-level details.
- Calculate item/modifier subtotals using integer minor units.
- Tax, service charge, discounts and final payable totals remain server-authoritative.

## Saved-order correction policy
Every correction after save requires the existing 6–12 digit owner or manager staff PIN. This includes item additions/removals, modifier changes, quantities, table assignment, order type and order-level details.

The `CorrectionAuthorizer` is a trust boundary. It must verify the existing PIN and return the authenticated actor. Cashier, waiter and kitchen roles are rejected. An offline authorization produces only a `pending_sync` amendment object; it does not mutate the cloud order or claim server acceptance.

## Required integration before enabling corrections in the POS UI
- Implement the authorizer using paired-device native secure storage. Never persist raw PINs or a reusable PIN verifier in IndexedDB.
- Add owner-authorized online enrollment/rotation/revocation of device-bound offline PIN credentials.
- Enforce persistent failed-attempt lockout across app restarts and device sessions.
- Persist amendments in a durable scope-keyed outbox before acknowledging a correction.
- Add server-side append-only amendment and revision lineage, idempotency, authorization evidence, conflict detection and atomic tax/total recomputation.
- Never rewrite payment, receipt or immutable financial ledger rows. Paid orders require a separate refund/adjustment workflow.
- Reconcile amendments only after server acceptance. Pending corrections must not create cloud sales, payments, tax receipts or inventory movements.

This PR deliberately does not claim that offline PIN verification, durable amendment persistence, server amendment acceptance or the visual waiter UI is complete. Those require the native secure credential lifecycle and audited server amendment endpoint.
