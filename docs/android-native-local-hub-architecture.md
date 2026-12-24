# Android-native local hub architecture

## Status

Draft architecture and security contract for running the restaurant-local kitchen hub on a second Android device using the same Restaurant POS APK. This document is not an implementation-complete feature and does not claim that an Android device can host the hub yet.

## User-facing requirement

The same installed APK must support two roles on separate Android devices:

- **Hub device:** starts and supervises the local hub, exposes a secure LAN endpoint, and displays pairing QR/code administration.
- **Terminal device:** pairs to that endpoint and operates as waiter, kitchen, or cashier according to the one-time code.

The hub role is an explicit owner/manager-authorized mode. It must not be enabled merely because a user opens the app on a second phone.

## Required native components

1. **Foreground service**
   - Android foreground service with a persistent notification while LAN hosting is active.
   - Explicit Start/Stop controls, notification stop action, and visible lifecycle state.
   - Startup recovery after process death/reboot only when the user has explicitly enabled persistent hub hosting and Android permits it.
   - Handle Android foreground-service type and notification permission requirements for supported OS versions.
   - Never report Running until the HTTPS listener, database and pairing store are all ready.

2. **Durable local storage**
   - Android-native SQLite database for kitchen tickets, immutable status events, pairing-code hashes, paired devices, token hashes, expiry and revocation.
   - Preserve the existing transaction, uniqueness, tenant/outlet scoping, idempotency and event-cursor semantics from the Node hub.
   - Use WAL and durable commits; recover cleanly after abrupt process termination.
   - Store TLS private-key material and other device secrets using Android Keystore. Never store bearer tokens or pairing secrets in ordinary preferences, WebView storage, logs or QR history.

3. **LAN HTTPS server**
   - Port the existing authenticated hub routes and response contracts to a native Android server implementation.
   - Bind only to the local network interface(s), not public internet interfaces.
   - Reject plaintext LAN traffic. Keep cleartext traffic disabled.
   - Generate a per-hub TLS identity whose private key is protected by Android Keystore.
   - Display the certificate SHA-256 fingerprint in hub administration and include it in the pairing bootstrap payload.
   - The terminal app must use a native HTTPS transport that verifies the pinned fingerprint during pairing and subsequent hub requests. Do not weaken WebView/system TLS validation globally or accept arbitrary self-signed certificates.
   - Keep CORS/origin checks as defense in depth; authentication and tenant/device scope must be enforced by the server, not by client-supplied request fields.

4. **Capacitor bridge and UI**
   - Add a narrowly scoped Capacitor native plugin for hub lifecycle, status, QR bootstrap, and authenticated local-hub transport.
   - Add a Hub mode entry in the existing app shell, with explicit owner/manager authorization and business/outlet scope confirmation.
   - Keep Terminal pairing as a separate mode. Do not allow a terminal device to silently become a hub.
   - Show the actual LAN address(es), HTTPS port, certificate fingerprint, connected/paired devices, service status and last error. Do not show placeholder hostnames as if they were reachable.

5. **Pairing administration**
   - Create one-time codes using the existing role and outlet scope rules; only store code hashes.
   - QR payload contains the hub HTTPS URL, one-time pairing secret, and TLS certificate fingerprint. It must not contain a bearer token or long-lived credential.
   - Default code lifetime remains 180 seconds, bounded to 30–300 seconds; successful exchange consumes the code exactly once.
   - Show expiry countdown and provide explicit regeneration/revocation controls.
   - Rate-limit failed attempts and preserve existing single-use/attempt-limit behavior.
   - Do not write pairing secrets to analytics, logs, crash reports or clipboard automatically.

## API compatibility

The Android implementation must preserve the existing contracts in:

- `hub/http-server.ts`
- `hub/pairing.ts`
- `hub/sqlite-repository.ts`
- `src/local-kitchen-hub.ts`
- `client/device-pairing.ts`

The existing Node hub remains supported for desktop/Linux hosts. Avoid changing the existing API semantics solely to fit Android. Where Android requires a native transport, keep the HTTP route and JSON contract compatible and test both implementations against shared contract fixtures.

## Security and operational invariants

- No unauthenticated kitchen routes; health status must disclose no tenant or secret data.
- Business, outlet, role and device identity are derived from authenticated pairing credentials, never request JSON.
- Pairing requires owner/manager authorization on the hub device and a one-time role-scoped code.
- Token rotation and device revocation remain supported.
- The hub is local-LAN infrastructure, not a public cloud endpoint.
- Local kitchen tickets remain kitchen workflow records. They do not create cloud sales, payments, tax receipts or inventory movements.
- Offline POS orders remain pending drafts until cloud acceptance; no payment is permitted before acceptance.
- If local storage, TLS, pairing, or service startup fails, the hub remains Stopped/Unavailable and must not expose a partial listener.
- If Android kills the service, the UI must show Stopped/Recovering accurately; do not imply uninterrupted hosting.

## Delivery slices

This is deliberately split into reviewable implementation increments:

1. **Native runtime and storage:** Kotlin service, Keystore TLS identity, SQLite repository and lifecycle tests; no LAN listener exposed until startup checks pass.
2. **Secure HTTPS transport:** Android server + certificate-pinned native client transport; shared route-contract tests against Node and Android implementations.
3. **Pairing and hub administration:** Capacitor bridge, owner/manager authorization, role-scoped QR/code generation, expiry/regeneration/revocation UI.
4. **Lifecycle and recovery:** foreground notification, stop/start, process-death recovery, reboot policy and state reconciliation.
5. **Device acceptance:** build/install on two physical Android devices on the same Wi-Fi; pair, publish and transition kitchen tickets, restart hub, test expiry/replay/revocation, and test internet loss/reconnect.

## CI and acceptance gates

- Typecheck and existing test suite remain green.
- Add Kotlin unit/instrumentation tests for service lifecycle, database transactions, pairing single-use/expiry/attempt limits, token rotation/revocation, TLS fingerprint pinning, and crash recovery.
- Android debug build must package the native plugin and foreground service.
- Static manifest tests must verify foreground-service declarations, notification permission handling, cleartext disabled, backup disabled, and only required network permissions.
- Physical two-device LAN acceptance is a separate gate; a successful CI build is not evidence of device-level operation.
- No release signing, Play Store publication, hosted D1 migration, production deployment, or production configuration changes are included.

## Current repository gap

The current hub runtime is Node.js-based and uses `node:sqlite`, `node:http`/`node:https`, filesystem APIs and Node process lifecycle hooks. The Android APK is a generated Capacitor host. Therefore, adding a QR screen or calling the Node entrypoint from the WebView is not a valid Android-hosted implementation. The native runtime and certificate-pinned transport are prerequisites, not optional polish.
