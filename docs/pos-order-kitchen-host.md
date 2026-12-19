# POS order and local-kitchen host lifecycle

The POS host composition root is `client/offline/pos-order-kitchen-host.ts`.

## Startup

After the authenticated staff/device session and paired local-hub transport are restored:

1. Construct `IndexedDbOrderOutbox`, `IndexedDbLocalKitchenStore`, and `LocalKitchenCoordinator` with the current business/outlet/device scope.
2. Construct the cloud ticket resolver and status reconciler with the authenticated POS API base URL and a token getter. Tokens are requested at send time and are never written to IndexedDB.
3. Construct `PosOrderKitchenHost` with those dependencies and call `start()`.
4. The host opens both local stores, repairs any outbox/local-ticket write gap, retries local LAN delivery, recovers accepted operations, resumes pending cloud acknowledgements, and only then starts cloud order sync.

## Saving an offline-capable draft

Call `host.saveDraft({ ...cloudOrderPayload, local_kitchen_order })`. The local kitchen snapshot contains display names, quantities, modifiers, notes, and prep stations; it is persisted only in the local outbox and is stripped before the cloud `POST /orders` request.

The host waits for the local ticket to be persisted and attempts LAN delivery before allowing an online cloud drain. If the LAN hub is unavailable, the ticket remains durable locally and can be retried with `localKitchen.syncPending()`. An order remains a pending draft until the cloud order endpoint confirms acceptance. Local kitchen tickets do not represent sales, payments, tax receipts, or inventory movements.

The local ticket store enforces one ticket per scoped order operation, including concurrent POS tabs. Retrying the same operation ID with a different local kitchen snapshot is rejected.

## Cloud acceptance and recovery

After server acceptance, the host pages through the authenticated, outlet-scoped KDS read API and selects ticket IDs whose order ID matches the accepted order. It does not derive IDs from local data. It then links the local ticket and replays queued status events through `POST /kds/reconcile-local-status` in version order.

A failed resolver or cloud acknowledgement leaves the accepted outbox result and local events durable. On the next startup the host retries accepted-operation linking and pending event replay. The existing cloud endpoint enforces accepted-order scope, registered-device identity, role policy, event idempotency, and contiguous local event versions.

## Important boundary

The current pairing shell does not yet contain a complete cart/order-entry UI or its authenticated session bootstrap. The host lifecycle is now implemented as a composition root for that POS shell; the eventual order-entry/session layer must supply the scoped dependencies and local kitchen snapshot. No browser-only credential persistence is introduced.
