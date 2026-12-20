# Waiter saved-order correction workflow

## Scope
The POS workspace now lists open/submitted orders that have no recorded payment or issued receipt. Selecting an order opens an editor for quantities, item additions/removals, line preparation notes, modifier selections, order type, table assignment and order notes. Menu prices and tax are never trusted from the client; the amendment endpoint reloads current catalog data and reprices the full active line set.

The saved-order read model is outlet-scoped to the authenticated session and returns at most 50 eligible orders. It returns active order lines and modifier option IDs needed to reconstruct the current revision.

## Authorization boundary
Every online submission requires a fresh 6–12 digit owner/manager PIN. The PIN is entered for that attempt only, sent over the authenticated HTTPS API request, and is never stored in IndexedDB or local storage. The API rechecks current staff status, role, outlet access, device revocation and PIN lockout on every attempt.

The current endpoint ties PIN reauthorization to the authenticated staff identity. Therefore the POS must be signed in as the active owner or manager to submit corrections; a waiter/cashier session can view eligible orders but cannot authorize a correction. This is deliberate fail-closed behavior pending a separate manager-approval handoff protocol.

## Durable submission and retries
The correction is first stored in the device/business/outlet-scoped amendment outbox with a stable UUID and expected order revision. A lease fences concurrent senders. The sender posts the complete active line set to `POST /orders/:orderId/amendments`; only an explicit server `accepted` response marks the outbox row accepted.

A transport failure returns the row to pending with backoff. Retrying requires a newly entered PIN; no credential is retained for background retries. Stale revision, authorization, validation and conflict responses become blocked and require refresh or correction before a new amendment is created. Replaying the same amendment UUID and payload is idempotent at the server.

Offline PIN authorization remains disabled in the UI. A correction cannot be treated as accepted, a sale, or a payment until the cloud endpoint confirms it. No payment or receipt is created by this workflow.

## Validation
Tests cover payload mapping, PIN non-persistence, accepted acknowledgement, network retry state, stale-revision blocking, durable outbox behavior and modifier selection validation. CI runs typecheck, POS build, hub typecheck, test suite and schema validation. No hosted migration, staging operation or deployment is performed by this PR.
