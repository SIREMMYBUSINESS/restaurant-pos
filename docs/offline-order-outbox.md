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

The outbox is now consumed by `client/offline/order-sync-client.ts`, which supplies an authenticated sender and foreground retry/reconnect scheduler. It still does not add a POS screen/PWA, service worker/background sync, automatic auth refresh, conflict-resolution UI, KDS live delivery, or hosted database/deployment changes. Offline capture remains hard-disabled; see `docs/offline-order-sync-client.md` for the release gate and client contract.
