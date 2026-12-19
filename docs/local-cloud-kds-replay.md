# Local-to-cloud KDS event replay

`OrderKitchenReconciliationLifecycle` connects accepted order-sync updates to
local ticket mapping and cloud status replay. Wire it into
`OrderSyncCoordinator.onUpdate` using `composeOrderSyncUpdateHandler`, and
call `lifecycle.resume()` after IndexedDB and the authenticated session are
restored at app startup.

The host must resolve the authoritative cloud station-ticket IDs for the
accepted order. Do not derive IDs from local ticket content. If mapping or
cloud acknowledgement fails, pending events remain in IndexedDB and are
retried by `resume()`.

Local kitchen status events are sent in append/version order. The cloud route
requires each event's expected version to match the number of previously
accepted local events for that local ticket. Exact concurrent retries are
resolved as replay only when every immutable ledger payload hash matches.

The LAN transport requires HTTPS for non-loopback addresses. Plain HTTP is
permitted only for loopback development. This protects the paired hub bearer
token when the waiter and kitchen devices communicate over the restaurant LAN.

The replay cursor is derived from the immutable cloud event ledger, not wall-clock
arrival times. A retry of an already committed event is checked against its
stored payload before the next-version guard is evaluated.
