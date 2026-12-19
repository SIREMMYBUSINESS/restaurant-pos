# Restaurant POS

Restaurant-first, multi-tenant point-of-sale and operations platform. The first product vertical is restaurants; the platform boundaries are designed to support additional verticals later without leaking restaurant-specific concepts into the shared core.

## Current status

This repository is being bootstrapped. The first development change establishes the D1 schema, a minimal Hono Worker entry point, and CI type-checking. It is not a production-ready POS and does not yet process orders or payments.

## Architecture direction

- **POS:** tablet-first installable web app, designed for offline order capture.
- **API:** Hono on Cloudflare Workers.
- **Persistence:** Cloudflare D1 for the initial deployment target.
- **Kitchen:** dedicated kitchen display surface, with real-time delivery added after the order lifecycle is stable.
- **Back office:** menu, staff, outlet, inventory and reporting management.
- **Tenancy:** business-scoped records; outlet-scoped operational records.
- **Payments:** provider adapters; never store raw card data.

## Development

Requirements: Node.js 20+ and npm.

```sh
npm install
npm run typecheck
npm run dev
```

Apply the initial schema to a local D1 database with Wrangler after configuring `wrangler.toml` for your local environment. Do not add production account IDs, database IDs, secrets, or credentials to this repository.

## Delivery protocol

Work is developed on isolated branches and reviewed through pull requests. CI and code review precede merges. Staging and production infrastructure changes, deployments, migrations against hosted databases, and payment-provider activation require separate explicit authorization.
