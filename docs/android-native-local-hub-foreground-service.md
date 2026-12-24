# Android local-hub foreground-service slice

## Included

- Adds a non-exported Android foreground service using the `connectedDevice` service type.
- Requires a fresh PIN login against the configured HTTPS POS API whenever Hub Start is requested, then verifies the server-derived staff role is `owner` or `manager` and the authenticated outlet/device scope matches.
- Does not persist the PIN or API bearer token.
- Creates/opens the Android SQLite store and ensures the Android Keystore certificate identity before reporting `foundation_ready`.
- Adds a persistent notification with an explicit Stop action and a narrow Capacitor bridge for start, stop and status.
- Extends manifest hardening with the service declaration, network and foreground-service permissions, while keeping backup disabled and cleartext disabled.

## Important limit

This is still not an operational LAN hub. The service deliberately reports `foundation_ready` and `lanHosting: false`; no HTTPS listener, pairing-code endpoint, QR generation, native pinned transport, or ticket route is available in this slice. It uses `START_NOT_STICKY`; process-death/reboot recovery is intentionally not enabled yet. The notification explicitly says LAN hosting is not enabled.

The service start is authorized by a fresh API PIN login and server-verified role/scope. Do not treat a client-provided role flag as authorization.

## Validation gates

CI and the unsigned Android debug APK must compile the native service and bridge. Physical Android notification/foreground-service behavior still requires device testing. Two-device LAN acceptance is blocked until the native HTTPS listener and pinned client transport are implemented.

No merge, deployment, hosted DB migration, production configuration, release signing, or Node hub changes are included.
