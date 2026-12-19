# Secure local hub pairing and runtime

## Run the local hub

Install dependencies, then start the standalone Node 22 hub:

```sh
npm install
HUB_DB_PATH=./data/local-kitchen.sqlite npm run hub:start
```

The default listener is `127.0.0.1:4318` and is intentionally loopback-only. To expose it to waiter and kitchen devices on the restaurant LAN, configure a LAN address/hostname and TLS certificate/key:

```sh
HUB_HOST=pos-hub.local \
HUB_PORT=4318 \
HUB_DB_PATH=./data/local-kitchen.sqlite \
HUB_TLS_CERT_FILE=/etc/restaurant-pos/hub.crt \
HUB_TLS_KEY_FILE=/etc/restaurant-pos/hub.key \
HUB_ALLOWED_ORIGIN=https://pos.example.local \
npm run hub:start
```

The daemon refuses non-loopback binding unless both TLS files are supplied. Never expose the local hub to the public internet. Use a trusted certificate whose name matches the local hostname and keep the private key readable only by the hub OS account. Browser clients must use the exact configured origin; do not use wildcard CORS.

## Pair a device

Pairing codes are created from the hub host's local administrative shell. This is the owner-controlled bootstrap boundary: the operator chooses the exact business, outlet, role and device label. The role is stored with the code and cannot be changed by the joining device.

```sh
HUB_DB_PATH=./data/local-kitchen.sqlite \
HUB_BUSINESS_ID=business-id \
HUB_OUTLET_ID=outlet-id \
npm run hub:pair-code -- --role kitchen --label "Main Kitchen Display"
```

The CLI prints a single-use 256-bit pairing secret. It expires after three minutes by default (configurable from 30 to 300 seconds with `HUB_PAIR_CODE_TTL_SECONDS`). Deliver it to the intended device over a trusted channel. The device exchanges it once at `POST /v1/pair/exchange`, then stores the returned bearer token in platform-protected device storage. Never place pairing codes or bearer tokens in order payloads, URLs, logs, screenshots or IndexedDB order records.

The hub stores only SHA-256 digests of pairing codes and device bearer tokens. A successful exchange consumes the pairing code and creates a device record bound to business, outlet, role and label. Tokens expire after 90 days by default. `POST /v1/devices/me/rotate` atomically issues a replacement and revokes the old token. Owners/managers can revoke a device using `POST /v1/devices/:deviceId/revoke`; revocation invalidates every token for that device. A revoked device cannot reauthenticate.

## HTTP routes

- `GET /health`: local process health; no credential.
- `POST /v1/pair/exchange`: one-time pairing code exchange.
- `GET /v1/kitchen/tickets`: authenticated outlet queue.
- `POST /v1/kitchen/tickets`: authenticated, idempotent local ticket publish.
- `POST /v1/kitchen/tickets/:ticketId/status`: authenticated role-gated compare-and-set status event.
- `POST /v1/kitchen/reconcile`: link a local ticket to a cloud-accepted order and server ticket IDs.
- `POST /v1/devices/me/rotate`: rotate the calling device token.
- `POST /v1/devices/:deviceId/revoke`: owner/manager device revocation within the same outlet.

Business/outlet/device identity is derived from the paired-device record. Request JSON cannot elevate role or change tenant scope. Kitchen devices can prepare/mark ready; waiter devices can publish and mark served. All non-health kitchen routes require a valid bearer token.

## Discovery and network

On a LAN-bound start, the daemon advertises `_rposhub._tcp.local` over DNS-SD/mDNS (disable with `HUB_MDNS_ENABLED=false`). The TXT record contains only protocol version, scheme and endpoint paths—never tenant IDs or credentials. Run `npm run hub:discover` on a native/local companion environment to list discovered hubs; it prefers the advertised hostname so TLS certificate validation is preserved. Browser PWA clients can use the configured `.local` hostname or a manually entered endpoint because browsers do not expose general mDNS browsing APIs. Do not hard-code the hub's changing IP in the POS client. The POS pairing module supports camera QR scanning where the browser provides BarcodeDetector, with manual one-time code entry as fallback. The hub CLI prints a terminal QR code for the generated pairing secret. The browser POS must be hosted in a secure context for camera access. Ensure waiter and kitchen devices are on the same Wi-Fi/LAN and that client/AP isolation is disabled.

## Persistence and sale boundary

The local SQLite database uses WAL, FULL synchronous commits, foreign keys and atomic status-event/ticket transitions. Back up the database file together with its WAL state using SQLite's backup API or a quiesced copy; do not copy only the main database file while the process is active.

A local kitchen ticket is not a cloud sale, payment, tax receipt or inventory movement. Offline drafts remain unchargeable. Cash is recorded only after cloud order acceptance. This local hub does not provision or mutate hosted D1 and is not deployed by CI.
