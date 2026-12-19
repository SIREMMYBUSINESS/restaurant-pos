# Offline order outbox foundation

The browser-side outbox lives in `client/offline/order-outbox.ts`. It is intentionally isolated from the Cloudflare Worker runtime and is typechecked with `tsconfig.client.json`.

## Persist-before-send contract

- Call `open()`, then `enqueue(scope, payload)` before attempting the network request.
- The outbox creates one UUID operation ID and persists the exact JSON payload. A retry must reuse both values.
- The sender constructs the API request by adding the persisted `operationId` as `operation_id` to the stored payload. It must not regenerate the ID after a timeout or lost response.
- Scope is keyed by business, outlet and registered device. It is a local partitioning guard, not an authorization claim; the API continues deriving identity from the authenticated session.
- Bearer tokens are never stored in IndexedDB. The caller supplies current credentials at send time.
- The payload is bounded to 256 KiB and 100 order lines.

## Claiming and delivery safety

`claimNext` uses one IndexedDB readwrite transaction to lease the oldest due operation. This serializes competing tabs sharing the same database. A lease expires after 30 seconds by default and can be reclaimed after a tab crashes or closes.

Every completion/failure update requires the current lease token. A worker that lost its lease cannot overwrite a newer worker's result. A timed-out request is retried with the same operation ID and payload, relying on the server's idempotency contract to prevent duplicate orders.

## Retry and conflict policy

- Network failures, HTTP 408/425/429 and 5xx responses are retryable.
- A valid `Retry-After` value is honored up to one hour; otherwise bounded exponential backoff with full jitter is used (1 second base, 5 minute cap).
- HTTP 409 is blocked as a conflict; HTTP 401 is blocked pending re-authentication; HTTP 400/403/404/422 and other non-retryable client errors are blocked for explicit intervention.
- After 12 failed attempts, the operation is blocked rather than discarded.
- Blocked operations remain persisted. `unblock` is an explicit operator/client action and does not change the operation ID or payload.
- Successful operations remain in the local store with the server result so callers can reconcile UI state.

## Client integration and sale boundary

`client/offline/order-sync.ts` connects the outbox to `POST /orders` and the cash-payment endpoint. It starts an online/offline listener, drains due operations when connectivity returns, and schedules the next retry using the persisted `nextAttemptAt`. Credentials are obtained at send time and are never written to IndexedDB. HTTP 401 blocks for re-authentication; conflict and permanent validation errors remain visible as blocked drafts.

An offline order is a **draft**, not a sale: it is not charged, has no server order ID, and creates no KDS ticket until the server accepts it. The sender reuses the persisted operation ID and payload. The server's transactional order endpoint creates the order and station-grouped KDS tickets together; a lost response therefore replays the same result without duplicate tickets. `OFFLINE_SALES_ENABLED` remains `false`; this integration supports draft capture and later synchronization, not an offline sale.

A draft may carry a cash tender intent only when staff confirm that cash was physically collected. After the order is accepted, the sender posts the tender with a separate stable idempotency key. Cash is recorded as paid only after the server confirms `status=recorded`; the payment and order-status update are server-side and idempotent. Cash is the only verified tender in this phase. Mobile-money and card payments are not marked successful and require a future provider settlement integration.

This is a browser-side integration library, not a finished visual POS/PWA. It does not provide a cashier screen, automatic token refresh, conflict-resolution UI, push KDS delivery, hosted database migration, or deployment. The application must display `pending_sync`, `syncing`, `blocked` and `accepted` states and keep the offline-sales feature flag disabled until the complete client UX is verified.
