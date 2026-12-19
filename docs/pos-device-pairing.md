# POS device pairing and credential storage

## Pairing UI

The framework-neutral browser module is `client/device-pairing.ts`. A POS shell mounts it into a root element with a `DevicePairingClient`. It supports:
- camera QR scanning where the browser exposes `BarcodeDetector` and camera permission is granted;
- manual one-time pairing-code entry as a universal fallback;
- a device label and a server-returned device role/outlet confirmation;
- no role, business or outlet selection on the joining device—the one-time code already fixes those values.

The hub host's `npm run hub:pair-code` command prints the one-time secret and a terminal QR code. The QR contains only the short-lived pairing secret, not the bearer token or tenant details. Pairing codes expire after the configured TTL and are single-use.

## Native protected storage is mandatory

`NativeDeviceCredentialStore` implements the POS credential-store contract over an injected `NativeSecureStorageBridge`. The host application must wire that bridge to an OS-backed keystore/keychain (for example Android Keystore or iOS Keychain via an audited native secure-storage plugin).

**Do not** implement the bridge with `localStorage`, `sessionStorage`, IndexedDB, URL parameters, app logs or an ordinary preferences store. The pairing client persists the returned token before it reports success. If the native vault is unavailable or locked, pairing fails closed; it never falls back to browser storage.

The current repository has no native application shell or secure-storage plugin. This PR provides the tested bridge contract and adapter, not a claim that a native keystore is already wired on a deployed device. A browser-only build must not enable persistent hub pairing until the native host injects a verified implementation.

## Transport and token handling

The pairing client requires HTTPS except for loopback development hosts. It sends the pairing code in a POST body with `cache: no-store`, validates the server response, and persists the bearer token through the injected vault. The pairing secret and token are not placed in browser storage by this module. QR scanning requires a secure browser context and camera permission; manual entry remains available when camera scanning is unsupported.

## Test and release boundary

Run `npm run typecheck` and `npm run test`. The client tests use a fake native-vault bridge to validate the storage contract; they do not substitute for device-level validation of the actual Android/iOS keystore plugin.

No local hub installation, hosted D1 migration, provisioning, deployment or production changes are part of this PR.
