# Local-first KDS and cloud reconciliation

## Architecture

The waiter POS and kitchen display communicate with a restaurant-local hub over the same Wi-Fi/LAN. Internet access is not required for local ticket delivery. The local hub is the LAN authority for the kitchen queue; the cloud remains the authority for accepted sales, payment records, reporting and multi-outlet management.

The client implementation in `client/offline/local-kitchen.ts` persists a ticket in IndexedDB before attempting LAN delivery. A failed LAN request leaves it in `pending_delivery`; `syncPending()` replays the same local ticket ID and order operation ID when the hub is reachable. Kitchen status changes are persisted locally first and carry stable event IDs and expected versions.

The hub domain service in `src/local-kitchen-hub.ts` enforces authenticated identity scope, role permissions, idempotent ticket creation, compare-and-set status transitions and cloud reconciliation. The repository interface is deliberately injected so the local runtime can supply durable SQLite storage.

## Network behavior

- Internet down, Wi-Fi/LAN healthy: waiter POS posts to the local hub; KDS reads the local queue. Cloud sync is deferred.
- LAN unavailable: the POS keeps the ticket and status events in IndexedDB. Delivery resumes through `syncPending()`.
- Hub restarts: production adapter must restore the same durable SQLite database before accepting traffic.
- DHCP address changes: configure a discoverable local hostname (for example `pos-hub.local`) or a pairing/QR bootstrap. Do not hard-code a tablet or hub IP. mDNS availability varies by router and client OS; provide a controlled fallback.
- The router must not enable wireless client/AP isolation between waiter and kitchen devices. Devices have unique IP addresses on the same LAN/subnet; they must never be configured with the same IP.

## Sale, payment and reconciliation boundary

A local ticket is operational kitchen work only. Its local status does not create a sale, payment, tax receipt or inventory deduction. Offline sales remain disabled. Cash can be recorded only after the cloud accepts the order and the existing cash endpoint confirms the collected tender. Mobile-money and card settlement remain unverified.

When internet returns, the order outbox submits the original operation ID. The cloud order API remains idempotent and creates authoritative server KDS tickets transactionally. The client then calls the hub reconciliation operation with the same operation ID and cloud order/ticket IDs. Local and cloud tickets must be linked, not displayed as two independent kitchen orders. Local kitchen status events are replayed with stable event IDs and version checks; stale/conflicting transitions require operator review rather than silent overwrite.

## Security and deployment boundary

The hub must authenticate paired devices and derive business/outlet/device scope from the authenticated pairing record, never from request JSON. Use TLS where feasible, short-lived scoped credentials, rotation/revocation, and network-level isolation. Do not expose the hub to the public internet or store cloud bearer tokens in local ticket records.

This foundation is extended by the durable SQLite repository and authenticated HTTP daemon in `hub/`, plus one-time device pairing and token rotation/revocation. The daemon advertises itself through DNS-SD/mDNS and also supports stable `.local` hostname/manual pairing-code fallback; in-app QR scanning and cloud KDS status reconciliation remain follow-up work. The daemon is not installed or deployed by CI. No hosted D1 migration, provisioning or production deployment is performed here.
