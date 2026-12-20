# Manager approval handoff for saved-order corrections

**Status:** Proposed design (RFC only; no runtime behavior or schema changes in this PR).

## Decision

A waiter may prepare and submit a saved-order correction proposal while remaining signed in. A manager authorizes that exact proposal with their own 6–12 digit PIN in a dedicated approval step. The manager does **not** sign into the waiter account, replace the waiter's bearer token, or inherit the waiter's session.

For the first implementation, approval is performed on the same currently paired POS terminal: the waiter keeps their session, and a manager-approval modal asks for the manager's staff identity and PIN. The API verifies the manager independently against current staff status, role, outlet access and PIN hash. The approval is a one-time authorization of one immutable proposal, not a temporary role elevation.

This deliberately avoids introducing shared manager sessions, cross-device notifications, SMS/email approval, or a general-purpose manager impersonation feature.

## Actors and trust boundaries

- **Requester:** the authenticated waiter/cashier who owns the current POS session and creates the proposal.
- **Approver:** a different active staff identity whose current database role is `owner` or `manager`, with access to the same business and outlet.
- **POS terminal:** the requester's authenticated, non-revoked paired device. The existing waiter session remains the requester's session throughout.
- **Server:** authoritative for staff role/status, outlet membership, device revocation, order revision, catalog pricing, tax, idempotency and approval state.

The requester and approver must be different staff users. A manager may not approve their own proposal by supplying another staff ID. No role value supplied by the client is trusted.

## Proposed lifecycle

```text
draft (device only)
  -> pending_sync (device outbox; no cloud order change)
  -> awaiting_manager (server proposal; no cloud order change)
  -> accepted (manager proof + current revision + atomic amendment commit)
  -> rejected | expired | stale | cancelled
```

Only `accepted` means the correction was applied. Pending or awaiting-manager proposals are not sales, payments, receipts, inventory movements or authoritative KDS changes.

### 1. Create proposal

The waiter edits the saved order and submits:
- stable proposal UUID;
- order ID and expected revision;
- full replacement active-line set, modifiers, notes and order details;
- required reason.

The existing authenticated waiter session must have a device ID and current outlet access. Server validates request shape, order eligibility and current revision, then persists a canonical payload and hash as `awaiting_manager`. It does not mutate the order, lines, tax, KDS, audit projection of a completed amendment, or payment state.

The server returns a short-lived proposal ID and expiry. Proposal creation is idempotent by requester device + proposal UUID + canonical payload hash. Reuse of the same UUID with a different payload is a conflict.

Only one live `awaiting_manager` proposal per order is allowed. A second proposal for that order receives a conflict and must refresh the order/proposal state first. This prevents two waiters from preparing competing replacements against the same revision.

### 2. Manager approval

The POS displays the proposal summary (before/after lines, quantities, modifiers, table/order details, reason, requester name and proposal expiry). The manager explicitly selects their staff identity and enters their own PIN.

The approval request carries the proposal ID, manager staff-user ID, PIN, and a client-generated approval-attempt UUID. It is sent over HTTPS and is never stored in IndexedDB, local storage, logs, analytics or proposal JSON.

The server independently verifies:
1. proposal is pending, unexpired and scoped to the authenticated requester's business/outlet;
2. manager ID differs from requester ID;
3. manager is active and currently has role owner or manager;
4. manager has current access to the same outlet;
5. requester's paired device and session are still active and not revoked;
6. manager PIN matches the manager's current stored PBKDF2 verifier;
7. manager's approval-attempt lockout is not active;
8. order remains eligible and its revision equals the proposal's expected revision.

A failed PIN or ineligible manager does not disclose which check failed. Lockout is persistent and scoped to business, outlet, terminal device and manager identity, with the existing five-failures / 15-minute policy. Successful verification clears that manager/device attempt counter.

The approval is **not** a session login. It does not issue a bearer token, update the waiter's role, change the waiter's staff identity, or create a manager session. The requester continues using the original session.

### 3. Atomic apply

After PIN verification, the server revalidates the proposal and current order/catalog state, then applies the exact persisted proposal through the same server-side repricing and tax calculation used by the existing transactional amendment endpoint.

The final D1 transaction/batch must atomically:
- compare-and-set proposal state from `awaiting_manager`;
- compare-and-set order revision and eligible status;
- append the immutable order-amendment ledger record;
- append immutable kitchen amendment delta events;
- update the order and active order-line/modifier/tax projections;
- preserve original kitchen-ticket-line snapshots;
- append audit attribution with both requester and approver identities;
- complete the approval idempotency operation and persist the accepted result.

If any guard fails, no partial order/KDS mutation is allowed. A stale revision transitions the proposal to `stale`; the waiter must refresh and create a new proposal. A replay of the same approval-attempt UUID and payload returns the original result. A changed payload under the same UUID is rejected.

The PIN check occurs before the atomic apply transaction, but the manager's role/status/outlet membership and device/session revocation must be checked again immediately before the write batch. Database guards must prevent two concurrent approvals from applying the same proposal.

## Proposed API surface

- `POST /orders/:orderId/amendment-proposals` — waiter creates an awaiting-manager proposal. No order mutation.
- `GET /orders/:orderId/amendment-proposals/:proposalId` — requester reads current proposal state and summary, outlet scoped.
- `POST /orders/:orderId/amendment-proposals/:proposalId/approve` — manager identity + fresh PIN + approval-attempt UUID; atomic validation and apply.
- `POST /orders/:orderId/amendment-proposals/:proposalId/reject` — manager identity + fresh PIN; terminal rejection with audit attribution.
- `POST /orders/:orderId/amendment-proposals/:proposalId/cancel` — requester may cancel only their own pending proposal.

The existing direct amendment endpoint remains restricted to an authenticated owner/manager whose PIN matches their own identity. Waiter/cashier calls must use the proposal route; they must never be allowed to pass a manager ID/PIN to the direct endpoint.

## Proposed persistence model

A new immutable-history-oriented `order_amendment_approvals` table (or equivalent normalized proposal/approval tables) should include:
- proposal ID, business/outlet/order IDs, requester staff ID and requester device ID;
- expected order revision, canonical proposal JSON and SHA-256 payload hash;
- state, created/updated/expiry timestamps and terminal reason;
- approver staff ID and approval timestamp when accepted/rejected;
- approval-attempt UUID and result reference for idempotent replay.

Do **not** persist the PIN, PIN hash, a reusable PIN proof, bearer token, or a client-provided role. If immutable audit history is separated from mutable proposal state, enforce append-only approval/rejection events and a unique constraint for one terminal decision.

Retention: expire pending proposals after 10 minutes; retain terminal proposal/audit records according to the restaurant's operational audit-retention policy. Expiry is enforced on every read/write, not only by a cleanup job.

## Failure and recovery semantics

| Condition | Result |
|---|---|
| Network loss before proposal creation | Keep local outbox item pending; no cloud mutation |
| Proposal created, manager not yet approved | `awaiting_manager`; order unchanged |
| Invalid manager PIN / lockout | Remain awaiting manager; rate-limit; no mutation |
| Manager rejects | `rejected`; order unchanged |
| Requester cancels | `cancelled`; order unchanged |
| Proposal expires | `expired`; new proposal required |
| Order revision changes | `stale`; refresh and create a new proposal |
| Device/session revoked | Deny approval; proposal cannot be applied from that session |
| Duplicate approval request | Return original result; never apply twice |
| Any transaction failure | Roll back all order, ledger, KDS and audit writes |

Offline PIN approval remains disabled. Offline edits can be stored locally and replicated to the local kitchen as pending-sync work, but cloud manager approval and authoritative KDS correction occur only after the proposal reaches the server and is accepted.

## UI contract

- Waiter view: `Draft`, `Pending sync`, `Awaiting manager`, `Accepted`, `Rejected`, `Expired`, `Stale`, `Cancelled`.
- Manager modal: clearly identifies the requester and exact order/revision; displays a before/after diff and reason; requires an explicit Approve or Reject action and fresh PIN.
- Do not display or copy the PIN into error text, telemetry, crash reports or logs.
- After approval, waiter UI receives the accepted state through polling/refresh and can continue using the original session.
- Never optimistically mark a proposal accepted or update authoritative cloud KDS before the server confirms.

## Required tests before implementation can merge

1. Waiter can create a proposal but order/order-line/tax/KDS projections remain byte-for-byte unchanged.
2. Manager can approve using their own staff ID/PIN while waiter's session ID and token remain unchanged and usable.
3. Waiter cannot approve; cashier cannot approve; inactive staff and cross-outlet manager cannot approve.
4. Requester cannot approve own proposal, even if requester role was stale or client submits another staff ID.
5. Invalid PIN lockout is persistent and scoped to manager + device + outlet; successful approval clears the counter.
6. Revoked requester device/session and revoked manager/device are rejected.
7. Expiry, cancellation, rejection and stale revision are terminal and do not mutate the order.
8. Two concurrent approval requests produce exactly one amendment and one set of KDS events.
9. Approval replay is idempotent; same attempt ID with altered payload is rejected.
10. The accepted amendment reprices against current catalog and tax rules, retains immutable original KDS snapshots, and attributes both requester and approver.
11. PIN is absent from all persisted records, outbox items, logs and audit metadata.
12. Offline proposal remains pending until cloud submission; no offline manager PIN or cloud acceptance is implied.

## Delivery sequence

1. Merge this RFC after review.
2. Implement proposal persistence and create/read/cancel endpoints in an isolated draft PR.
3. Implement manager PIN verification, approval/rejection and atomic apply in a separate isolated draft PR.
4. Add waiter/manager UI and state reconciliation in a separate isolated draft PR.
5. Run GitHub Actions CI and Android debug build. Physical shared-terminal tests remain required before production rollout.

No schema, API, migration or runtime behavior is changed by this design document.
