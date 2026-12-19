# Durable local KDS hub runtime

## Components

- `hub/sqlite-repository.ts` stores kitchen tickets and immutable status events in a local SQLite database.
- `hub/http-server.ts` exposes the local kitchen HTTP API and requires an authenticator callback for every non-health route.
- `src/local-kitchen-hub.ts` remains the domain boundary for outlet scope, role permissions, idempotency and status transitions.

The SQLite repository enables foreign keys, WAL journaling, FULL synchronous commits and a bounded busy timeout. Ticket creation has a unique key on (business, outlet, order operation); kitchen events have a unique key on (business, outlet, event ID). Status event insertion and ticket version/status update happen in one `BEGIN IMMEDIATE` transaction. A failed compare-and-set rolls back the event as well.

The HTTP adapter accepts only JSON object bodies, caps request bodies at 256 KiB by default, disables caching, rejects unapproved browser origins when an origin allow-list is configured, and derives all business/outlet/device identity from the injected authenticator. Request JSON cannot choose the tenant or source device.

## Current runtime boundary

This increment supplies the durable repository and authenticated HTTP adapter. The pairing credential store, owner-authorized pairing ceremony, token rotation/revocation, executable daemon entrypoint, and mDNS discovery are intentionally a separate security increment. Until that increment is merged, the server must only be embedded by a trusted host that supplies an authenticator; do not expose an unauthenticated hub on the LAN.

The adapter binds to loopback when its caller chooses the default Node server behavior. LAN binding and TLS policy must be explicit in the later runtime configuration. Never expose this service to the public internet.

## Operational boundary

Local tickets are kitchen workflow records only. They do not create cloud sales, payments, tax receipts or inventory movements. Cloud acceptance remains the only point at which the order becomes a sale; cash is recorded only through the existing accepted-order cash endpoint. No hosted D1 migration, hub installation, provisioning or deployment is included.
