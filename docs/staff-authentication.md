# Staff authentication and device controls

## Authentication contract

- Staff authenticate with a business slug, staff ID, outlet ID and a 6–12 digit PIN.
- The staff identity must be active, the business and outlet must be active, and an explicit `staff_outlet_access` row must exist.
- PINs use salted PBKDF2-HMAC-SHA-256 (600,000 iterations, 256-bit output). The encoded format is `pbkdf2-sha256$iterations$saltHex$derivedKeyHex`. Raw PINs are never persisted or logged.
- The login response returns a 256-bit random bearer token once. Only its SHA-256 digest is stored in `auth_sessions.token_hash`.
- Sessions expire after 12 hours. Logout and device revocation revoke sessions. Every authenticated request rechecks staff, business, outlet, device and outlet-access state.
- Login failures use a generic response and a persistent per-business/staff/source-IP digest throttle: five failures trigger a 15-minute lock. Invalid credentials do not disclose which field failed.
- Successful login creates a device bound to the staff member and outlet. Device revocation is restricted to owner/manager roles and the active outlet.
- Authentication success, session revocation and device revocation append audit events.

## Endpoints

### `POST /auth/pin`

JSON body: `business_slug`, `staff_user_id`, `outlet_id`, `pin`, optional `device_label`.

Returns a bearer token, expiry, staff summary, outlet and device IDs. Do not persist the plaintext token in logs or analytics; the POS client must keep it in protected local storage.

### `GET /auth/me`

Requires `Authorization: Bearer <token>`. Returns the authenticated staff, business, outlet and device scope.

### `POST /auth/logout`

Requires a bearer token; revokes the current session.

### `POST /devices/:deviceId/revoke`

Requires an owner or manager bearer session. The device must belong to the same business and outlet as the current session. Revocation cascades to its active sessions.

## Security boundaries and follow-up

- There is no public PIN enrollment/reset endpoint. Initial PIN provisioning must be implemented behind a separately authorized owner workflow; do not write plaintext PINs to the database.
- This PR does not expose menu, order, payment, refund or KDS routes. Those routes must consume the authenticated principal and apply role + outlet authorization server-side.
- PBKDF2 is used because Web Crypto is available in Workers; benchmark its CPU cost in the intended Cloudflare plan before enabling production login. Argon2id remains preferable where a supported implementation and execution budget are established.
- The persistent throttle is keyed by business slug, staff ID and Cloudflare source IP. Deployments behind another proxy must establish a trusted source-IP policy and add edge-level rate limiting. The database throttle alone is not a substitute for platform WAF limits.
- Hosted migration, production deployment, secret provisioning and live staff enrollment are outside this change.
