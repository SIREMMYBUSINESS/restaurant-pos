# Offline order client integration

## Current release gate

`OFFLINE_ORDER_CAPTURE_ENABLED` is hard-coded to `false`. `OrderSyncClient.submit()` rejects a new order immediately when `navigator.onLine` is false. It does not enqueue that order. This is intentional: offline sales are not enabled by this repository change.

An order submitted while online is persisted to IndexedDB before the network request. If the connection fails after submission begins, the same operation ID and byte-for-byte payload remain pending for idempotent retry. A pending or blocked operation is **not** a confirmed order and must not be sent to the kitchen, paid, printed as a completed sale, or treated as accepted until a successful server response is stored.

## Client integration contract

Construct `IndexedDbOrderOutbox` once per browser profile, then construct `OrderSyncClient` with:

- The authenticated business/outlet/device scope from the current `/auth/me` session.
- The `/orders` endpoint (or the configured API origin plus `/orders`).
- A callback that returns the current bearer token at send time. Tokens are never stored in IndexedDB.
- The browser online-state callback (defaults to `navigator.onLine`).

Call `open()` before use. Route new order submission through `submit(payload)`; do not write directly to the outbox from UI code. A `confirmed` result includes the server result. A `sync_pending` result must be visibly presented as unconfirmed and must not trigger kitchen/payment side effects.

## Sender and retry behavior

- Every send is an authenticated `POST /orders` with the stored payload plus its persisted `operation_id`.
- A network failure is ambiguous: the API may already have committed. The client retains the same operation ID and exact payload for replay; the server's idempotency ledger returns the original result.
- 408, 425, 429 and 5xx/network failures use the outbox's bounded retry schedule. 409 payload conflicts and permanent 4xx responses are blocked.
- 401 blocks the operation pending staff reauthentication. After a new session is established, the caller may invoke `resumeAfterReauthentication()`; no token refresh or silent auth retry is performed.
- Leases and fencing tokens prevent competing tabs from completing the same operation concurrently.
- `OrderSyncScheduler` drains due work on startup, browser reconnect, tab visibility restoration and a 15-second interval while the page is visible. It stops cleanly when the client is torn down.
- The scheduler runs in the foreground page. There is no service worker or guaranteed background execution after the POS tab is closed.

## Verification and remaining work

The integration tests use fake IndexedDB, the real Hono `POST /orders` handler, the repository's actual SQL migrations, and an in-memory SQLite D1-compatible transaction adapter. They simulate a server commit followed by a lost HTTP response, then reconnect and replay; the expected result is one order, one sync ledger entry and one kitchen ticket.

Before enabling offline capture, still require a real POS UI/PWA, explicit pending/blocked state UX, safe local device storage policy, session/device revocation handling, browser/device matrix testing, and a separately reviewed release-gate change. No offline capture flag may be enabled by environment configuration in this PR.
