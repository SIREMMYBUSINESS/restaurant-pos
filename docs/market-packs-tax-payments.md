# Market packs, tax and payment adapters

## Country packs

Market-specific defaults live in `src/markets.ts`. The Gambia (`GM`) pack uses GMD with two decimal places, VAT at 15% (1,500 basis points), inclusive pricing by default, and cash, Wave, QMoney, AfriMoney and card tender options. Unknown countries resolve to a neutral USD pack with no configured tax rate.

The pack is a product default, not a legal determination. A Gambia outlet collects the configured VAT only when an administrator explicitly marks it registered and supplies a registration number. Confirm registration status, applicable rates, thresholds, service-charge treatment and receipt wording with GRA before live use. Do not infer registration from turnover or from a non-empty arbitrary tax field.

## Tax calculations

All monetary values are integer minor units. Each item may inherit the outlet's default rate or carry an explicit override (including an explicit zero-rated override). Item tax rates and labels are grouped for receipt breakdown; each group is rounded once. Inclusive tax is extracted from the gross amount. Exclusive tax is added to the amount due. Service charge is calculated separately from the item subtotal and can be marked taxable or non-taxable at outlet level.

The order stores the tax mode, service charge, market code and registration-number snapshot. `order_taxes` stores the per-rate net and tax amounts. The total consistency trigger preserves the prior exclusive-tax formula for existing orders while supporting inclusive orders:

- Inclusive: subtotal + service charge - discount.
- Exclusive: subtotal + service charge + tax - discount.

Tax and order-total snapshots cannot be changed after a recorded payment. Payment-method codes must match an enabled tenant configuration and adapter; provider references are unique within a business/provider and immutable after recording. Receipt issuance stores immutable VAT, total, currency, tax-mode and registration-number snapshots.

## Payment adapter boundary

`src/payments/adapters.ts` exposes a provider-neutral adapter registry. Cash is recorded locally. Wave, QMoney and AfriMoney initially use `manual_reference`: staff enter the transaction reference after checking the customer's wallet confirmation. This records a staff-confirmed reference; it does not independently verify settlement with the operator.

No Modem Pay, Jokoor Pay, Wave, QMoney or AfriMoney network API is called by this change. No provider credentials or webhook endpoints are added. An automated aggregator adapter must not be enabled until its current API documentation, commercial terms, QR/USSD support, settlement/reversal semantics, idempotency model and webhook-signature verification have been reviewed. Adapter implementations should return pending until a verified provider event confirms settlement.

## API status and deployment boundary

`GET /market-packs` and `GET /market-packs/:countryCode` expose read-only pack metadata. Authenticated business/outlet configuration, order calculation, payment recording and receipt issuance routes are deliberately not exposed yet because the repository's authenticated API is still scaffold-only. The domain modules and schema are ready for those routes to be wired behind the planned staff-session and outlet-authorization layer.

Migration 0004 is for a later, explicitly authorized database migration. CI applies it only to an in-memory SQLite database.
