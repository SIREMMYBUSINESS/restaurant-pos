# Staging Worker and first owner bootstrap

This workflow is deliberately separate from production. It deploys only the
Worker named `restaurant-pos-api-staging`, targets only the D1 database named
`restaurant-pos-staging`, and runs only on manual dispatch against the GitHub
`staging` environment.

## TAKASHI VALOUR staging business

The requested business display name is **TAKASHI VALOUR**. Use these values
when configuring the GitHub `staging` environment:

- `STAGING_BUSINESS_NAME`: `TAKASHI VALOUR`
- `STAGING_BUSINESS_SLUG`: `takashi-valour` (proposed unique slug)

The business identity is not provisioned until the staging workflow is
manually run after the PR is merged and all protected settings are configured.

## One-time Cloudflare setup

In the Cloudflare dashboard, create a D1 database named
`restaurant-pos-staging`. Do not select or reuse the production
`restaurant-pos` database. Copy the new D1 database UUID.

Create a Cloudflare API token scoped to the account with only the permissions
needed to deploy Workers and manage the selected D1 database. Do not use a
Global API Key. Store it as the GitHub environment secret
`CLOUDFLARE_API_TOKEN`.

In GitHub, open **Settings → Environments → staging** and configure:

**Environment secrets**
- `CLOUDFLARE_API_TOKEN`: restricted Cloudflare API token.
- `STAGING_OWNER_PIN`: the initial owner's 6–12 digit PIN. Never put this in
  workflow inputs, repository files, issue comments or chat.

**Environment variables**
- `CLOUDFLARE_ACCOUNT_ID`: 32-character Cloudflare account ID.
- `STAGING_D1_DATABASE_ID`: UUID of the staging-only D1 database.
- `STAGING_BUSINESS_NAME`: `TAKASHI VALOUR`.
- `STAGING_BUSINESS_SLUG`: `takashi-valour`.
- `STAGING_OWNER_NAME`: owner display name.
- `STAGING_OWNER_EMAIL`: owner email (optional; set an empty value if unused).
- `STAGING_OUTLET_NAME`: first outlet display name.
- `STAGING_OUTLET_CODE`: first outlet code (for example `MAIN`).

Use a GitHub environment deployment reviewer if you want an approval gate
before the workflow can use these credentials.

## Run

After this branch is merged, open **Actions → Provision Restaurant POS staging
→ Run workflow**, choose `staging`, and run it. The workflow:

1. Validates all configuration and creates temporary Wrangler configuration.
2. Applies the repository's D1 migrations to the staging database only.
3. Creates the first GMD business, `Africa/Banjul` outlet, owner staff account
   and outlet access.
4. Deploys the staging Worker and checks `/health`.
5. Deletes temporary SQL/config files containing the derived PIN hash.

The workflow never prints or uploads the PIN or its hash. The SQL uses
`INSERT OR IGNORE` and only fills an owner's missing PIN hash; rerunning it
does not rotate an existing owner's PIN. A PIN reset must be a separate,
explicitly authorized operation.

## Values to enter in Android Hub Administration

After a successful run, open the workflow's summary:

- Cloud API address: the reported staging API base URL (the Worker URL).
- Business slug: `takashi-valour`.
- Staff user ID: `staff_owner`.
- Outlet ID: `outlet_main`.
- PIN: the value stored in the protected `STAGING_OWNER_PIN` secret.

The staging business uses GMD and the `Africa/Banjul` timezone. This is a
test tenant only. Do not use it for real customer transactions.

## Boundaries and limitations

- This workflow does not provision or modify production resources.
- It does not create payment-provider credentials or enable live settlement.
- It does not configure a custom domain.
- The Cloudflare D1 database must be created manually once so the workflow
  cannot accidentally select an existing database by name.
- The workflow must be run only after the GitHub environment variables and
  secrets are configured.
