# Android native local-hub implementation progress

## Slice 1: durable storage and device identity foundation

This increment adds two Android-native primitives to the generated Capacitor host:

- `LocalHubStore`: SQLite schema matching the Node hub's business/outlet-scoped ticket keys, idempotent order-operation uniqueness, immutable kitchen event keys, foreign-key relationship, WAL, full synchronous commits, and bounded busy wait.
- `LocalHubTlsIdentity`: creates a per-install RSA identity in Android Keystore and exposes only the SHA-256 certificate fingerprint. The private key is not exported.

The Android build workflow copies these sources into the generated Capacitor project before compiling and runs static regression checks in CI.

## Explicitly not implemented in this slice

- No foreground service or persistent notification.
- No HTTPS listener, LAN address discovery, or certificate-pinned client transport.
- No pairing-code generation, QR administration, or Capacitor UI bridge.
- No start/stop controls, process-death recovery, or reboot recovery.
- No changes to the existing Node hub or its route contracts.

Consequently, this increment does **not** make an Android phone a working hub yet. The classes are native foundations only; they are not exposed to the WebView or started automatically. The next slice must add an authorized foreground-service lifecycle and native bridge, then the HTTPS server and pinned terminal transport.

## Validation

- Python static regression tests are added to CI.
- Android debug workflow compiles the generated Android host with the new Java sources.
- A successful build is not physical-device acceptance. Two-device LAN testing remains mandatory.
- No merge, deployment, hosted database migration, production configuration, or release signing is included.
