# Android local-hub API behavior port

## Android-native behavior in this increment

- Pairing-code creation is available through the native Capacitor bridge after fresh owner/manager PIN authentication against the cloud POS API. Codes are scoped to business/outlet/role, hashed at rest, single-use, expire after a bounded 30–300 seconds (default 180 seconds), and are returned with the hub URL and TLS SHA-256 certificate fingerprint for QR bootstrap.
- `POST /v1/pair/exchange` consumes a code transactionally and creates a device plus a 32-byte opaque bearer token. Only the token hash is persisted; default token lifetime is 90 days.
- Every protected route authenticates the bearer token against token expiry/revocation and device revocation, then derives business/outlet/device/role from that record.
- `POST /v1/devices/me/rotate` atomically issues a replacement token and revokes the prior token. `POST /v1/devices/:id/revoke` is owner/manager scoped; managers cannot revoke owner/manager devices.
- Kitchen publish/list, event history, status transitions and reconciliation are backed by Android SQLite. Tickets and events are tenant/outlet scoped; transitions use version checks and immutable event rows; repeated event IDs are idempotent only when the original event identity matches.
- The foreground service starts the HTTPS listener on a detected private IPv4 LAN address and reports Running only after listener startup succeeds. The native terminal client continues to require the exact QR-pinned leaf certificate fingerprint.

## Node contract carried over

The Android handler mirrors the existing Node HTTP adapter paths and JSON envelopes: `GET /health`, `POST /v1/pair/exchange`, `POST /v1/devices/me/rotate`, `POST /v1/devices/:id/revoke`, `GET|POST /v1/kitchen/tickets`, `GET /v1/kitchen/tickets/:id/events?after_version=N`, `POST /v1/kitchen/tickets/:id/status`, and `POST /v1/kitchen/reconcile`.

The shared JSON contract fixture is exercised by the Node test suite and by the Android handler test running under Robolectric on the JVM. The Android test covers pairing exchange/replay, ticket publish/idempotency, role-specific kitchen operations, event replay/conflict, reconciliation, token rotation, and device revocation.

## Validation boundary

Robolectric executes the Android handler against Android framework shadows and SQLite without booting a full Android emulator. This keeps the Android API behavior suite runnable on standard GitHub-hosted Linux runners. It does **not** validate the real Android HTTPS listener, TLS certificate pinning/Keystore behavior, foreground-service lifecycle, QR camera flow, or device-to-device LAN connectivity. Those remain physical-device acceptance tests and are not claimed by CI.

Offline local kitchen tickets remain local kitchen state only. Reconciliation only attaches cloud IDs to an existing ticket after the cloud POS accepts the order; this code does not create sales, payments, receipts, tax records or inventory movements.

No cloud database schema, cloud API, production deployment, release signing or Node hub behavior is changed by this test-infrastructure change.
