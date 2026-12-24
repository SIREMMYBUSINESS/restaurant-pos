# Android local-hub HTTPS transport

## Implemented in this slice

- `LocalHubTlsIdentity` builds a server `SSLServerSocketFactory` from the per-install Android Keystore key. The private key is not exported.
- `LocalHubHttpsServer` provides a bounded TLS 1.2/1.3 HTTP/1.1 listener, binds only to an explicitly supplied non-loopback/non-wildcard LAN address, rejects transfer-encoded bodies, limits headers and request bodies, and delegates route handling to a narrow interface.
- `LocalHubPinnedHttpClient` provides a native terminal HTTPS client. It accepts only the exact SHA-256 leaf-certificate fingerprint obtained from the pairing bootstrap, checks certificate validity, rejects redirects and cross-origin requests, and bounds response sizes.
- `LocalHubApiContract` records the existing Node route paths; regression tests compare those paths with `hub/http-server.ts`.
- The Android installer copies the new transport sources into the generated Capacitor host.

## Deliberate boundary

This is a transport primitive, not yet an operational Android hub. The foreground service does not start this listener, the Capacitor bridge does not yet expose pinned requests, and the injected route handler is not yet backed by Android pairing/ticket repositories. No Android `/v1` route is claimed to be live in this slice.

The next implementation increment must port the Node semantics into the handler and durable Android repository:
- `GET /health`
- `POST /v1/pair/exchange`
- `POST /v1/devices/me/rotate`
- `POST /v1/devices/:id/revoke`
- `GET|POST /v1/kitchen/tickets`
- `GET /v1/kitchen/tickets/:id/events?after_version=N`
- `POST /v1/kitchen/tickets/:id/status`
- `POST /v1/kitchen/reconcile`

That port must preserve JSON field names, status codes, idempotency, tenant/outlet scoping, single-use pairing codes, token rotation/revocation, event cursors and transition conflicts. Shared executable fixtures—not only string/path checks—must verify parity against the Node implementation before the service is allowed to advertise Running.

## Security notes

The terminal's pin is a pairing bootstrap trust anchor. A mismatch fails closed; no global WebView trust override or arbitrary self-signed certificate acceptance is added. The TLS listener is not started by this PR, and physical LAN acceptance remains outstanding.
