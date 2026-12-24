# Android local-hub API behavior port

## Android-native behavior in this increment

- Pairing-code creation is available through the native Capacitor bridge after fresh owner/manager PIN authentication against the cloud POS API. Codes are scoped to business/outlet/role, hashed at rest, single-use, expire after a bounded 30–300 seconds (default 180 seconds), and are returned with the hub URL and TLS SHA-256 certificate fingerprint for QR bootstrap.
- `POST /v1/pair/exchange` consumes a code transactionally and creates a device plus a 32-byte opaque bearer token. Only the token hash is persisted; default token lifetime is 90 days.
- Every protected route authenticates the bearer token against token expiry/revocation and device revocation, then derives business/outlet/device/role from that record.
- `POST /v1/devices/me/rotate` atomically issues a replacement token and revokes the prior token. `POST /v1/devices/:id/revoke` is owner/manager scoped; managers cannot revoke owner/manager devices.
- Kitchen publish/list, event history, status transitions and reconciliation are backed by Android SQLite. Tickets and events are tenant/outlet scoped; transitions use version checks and immutable event rows; repeated event IDs are idempotent only when the original event identity matches.
- The foreground service now starts the HTTPS listener on a detected private IPv4 LAN address and reports Running only after listener startup succeeds. The native terminal client continues to require the exact QR-pinned leaf certificate fingerprint.

## Node contract carried over

The Android handler mirrors the existing Node HTTP adapter paths and JSON envelopes: `GET /health`, `POST /v1/pair/exchange`, `POST /v1/devices/me/rotate`, `POST /v1/devices/:id/revoke`, `GET|POST /v1/kitchen/tickets`, `GET /v1/kitchen/tickets/:id/events?after_version=N`, `POST /v1/kitchen/tickets/:id/status`, and `POST /v1/kitchen/reconcile`.

## Validation boundary

Current regression tests assert source-level route/behavior coverage and installer wiring. They are not yet executable cross-runtime contract fixtures, and no physical two-device LAN acceptance is claimed. Before production use, add shared request/response fixtures that exercise both Node and Android implementations for pairing replay/expiry, token rotation/revocation, role and tenant isolation, ticket idempotency, event replay/conflicts, cursor ordering, and reconciliation conflicts. Android runtime TLS/Keystore behavior also requires physical-device testing.

Offline local kitchen tickets remain local kitchen state only. Reconciliation only attaches cloud IDs to an existing ticket after the cloud POS accepts the order; this code does not create sales, payments, receipts, tax records or inventory movements.

No cloud database schema, cloud API, production deployment, release signing or Node hub behavior is changed by this PR.