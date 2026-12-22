# Restaurant POS

Restaurant-first, multi-tenant point-of-sale and kitchen operations platform. The initial market pack is Gambia. The repository contains an evolving implementation and automated test suite; it is **not yet production-ready**.

## Current implementation

### POS frontend

There is no top-level `frontend/` directory. The browser application is under `client/`:

- `client/main.ts` mounts the POS application.
- `client/app-shell.ts` contains the current waiter and kitchen screens.
- `client/pos-session.ts` handles staff sign-in/session integration.
- `client/device-pairing.ts` and `client/native-secure-storage.ts` implement paired-device setup and the native credential-storage adapter. The local hub can provide the cloud API address and business slug during pairing; see `docs/paired-cloud-pos-configuration.md`.
- `client/offline/` contains the IndexedDB order outbox, local kitchen store, sync coordinator and POS order/kitchen lifecycle host.
- `index.html` and `vite.config.ts` are the Vite application entry/build configuration.

The current UI is an early operational shell, not a complete restaurant product. It supports device pairing, staff sign-in, catalog loading, basic takeaway/dine-in/delivery order entry, local draft saving, kitchen display and local kitchen status actions. It does not yet provide the full menu-management, modifier-selection, table-management, split-payment, receipt, inventory, reporting or multi-outlet back-office experience.

### API and local kitchen hub

- **API:** Hono application in `src/`, intended to run on Cloudflare Workers.
- **Authentication:** staff PIN sign-in, device-bound sessions, logout and device revocation controls.
- **Catalog:** authenticated, outlet-scoped catalog reads.
- **Orders:** authenticated, transactional and idempotent order creation with server-derived prices and tax snapshots.
- **Cash:** an authenticated cash-payment recording endpoint for cloud-accepted orders. The UI does not yet expose a complete payment workflow.
- **Kitchen:** cloud KDS ticket listing, guarded status transitions and local-to-cloud status reconciliation.
- **Local hub:** standalone Node.js daemon in `hub/`, with durable SQLite storage, HTTPS-required LAN access, mDNS advertisement, one-time pairing and paired-device credentials.
- **Market metadata:** read-only market-pack endpoints.

The local hub is a separate process from the Worker API. A waiter device and kitchen device are intended to connect to the same restaurant LAN through the configured HTTPS hub address; mDNS discovery and TLS trust still require physical-device verification.

### Offline order and kitchen behaviour

- An order started without internet is stored as a local draft and labelled `PENDING SYNC`.
- The local kitchen ticket is persisted and sent to the local hub without waiting for cloud connectivity.
- A pending local draft is not a cloud-accepted sale and cannot be charged.
- Cloud order creation uses a stable operation ID and idempotent retry. Only server acceptance creates the authoritative cloud order/KDS tickets.
- Kitchen status events replicate between paired devices and remain queued for cloud reconciliation until the cloud order and authoritative ticket IDs are available.
- A local-only draft must not create a cloud payment, tax receipt or inventory posting.

These flows have automated unit/integration coverage, including restart/replay scenarios. They have **not** yet passed physical two-device LAN acceptance testing.

### Gambia market and payments

The Gambia market pack defines GMD minor units, a configurable default VAT rate of 15%, inclusive pricing defaults and cash/mobile-money/card adapter foundations. Tax calculations use integer minor units and snapshot tax details on accepted orders.

Cash is the only payment method currently verified as a server-recorded payment flow. Wave, QMoney, AfriMoney and card are not live settlement integrations. Manual-reference adapter support does not verify wallet settlement, provider webhooks or payment finality. GRA registration status, tax threshold and receipt wording must be confirmed for the individual business before live tax use; the default market rate is not proof of a business's registration or tax obligations.

## Repository layout

```text
client/       POS web application, session and offline client modules
src/          Hono API, auth, catalog, orders, KDS, tax and market modules
hub/          Local LAN kitchen hub daemon and CLI
migrations/   SQLite/D1 schema migrations
tests/        Automated unit and integration tests
scripts/      Schema validation and build hardening helpers
docs/         Architecture, security, native storage and device-test notes
.github/      CI and build workflows
```

## Development

Requirements: Node.js 22+ and npm. The current CI validates Worker, client and hub TypeScript, runs the Node test suite and validates the SQL schema.

```sh
npm install
npm run typecheck
npm run test
npm run build:pos
```

Run the API Worker locally:

```sh
npm run dev
```

Run the POS web application locally:

```sh
npm run dev:pos
```

Run the local kitchen hub daemon:

```sh
npm run hub:start
```

See the documents under `docs/` for pairing, local hub security, offline reconciliation and native credential-storage constraints. Browser-only mode deliberately does not store paired-device bearer credentials in local storage.

## Validation and release status

GitHub Actions currently validates code, tests, schema integrity and the web build. The Android debug-build workflow is available in the open draft PR [#29](https://github.com/SIREMMYBUSINESS/restaurant-pos/pull/29); it generates an unsigned debug APK on a GitHub-hosted runner. A successful build is not evidence of installation or acceptance on physical devices.

Still outstanding before a controlled pilot:

- Physical Android waiter/kitchen device testing on the same LAN, including offline draft delivery, event replication, reconnect and restart recovery.
- Native secure-storage, TLS certificate trust, mDNS and device lifecycle verification on the actual devices.
- Complete waiter/kitchen UX and the remaining restaurant workflows listed above.
- Owner-authorized PIN provisioning/reset and production-grade edge rate limiting.
- Live payment-provider settlement integrations and business-specific GRA/tax verification.
- Production D1 provisioning, migration/recovery rehearsal, deployment configuration, monitoring and operational runbooks.

No hosted D1 database has been provisioned or migrated, and no production deployment is implied by the current repository state.

## Delivery protocol

Work is developed on isolated branches and reviewed through pull requests. CI and code review precede merges. Staging and production infrastructure changes, hosted database migrations, deployments, signing/release publication and payment-provider activation require separate explicit authorization.
