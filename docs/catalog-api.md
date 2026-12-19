# Outlet-scoped catalog API

## Endpoint

### `GET /catalog`

Requires a valid staff bearer session from `POST /auth/pin`.

The API derives `business_id` and `outlet_id` from the authenticated session. It does not accept either identifier from query parameters or request bodies.

Returns:
- Active categories that are shared (`outlet_id IS NULL`) or assigned to the authenticated outlet.
- Active menu items whose category is active and available to that outlet.
- Modifier groups linked to those visible items, with active modifier options.
- Integer minor-unit prices and tax configuration fields, including nullable per-item tax overrides.

Categories and items are deterministically ordered. The response includes the authenticated `outlet_id` for client cache partitioning.

## Security and scope

- Every catalog query is constrained by the authenticated business.
- Outlet-specific categories are filtered against the session outlet; shared categories remain visible to all authorized outlets in the same business.
- Item visibility is inherited from its category because the current schema has no separate item-to-outlet assignment table.
- Modifier groups are returned only when linked to an active item visible in the current outlet.
- Inactive categories, items and modifier options are excluded.
- No catalog write, menu management, order, payment or KDS endpoint is added here.

## Client cache guidance

Partition any future IndexedDB catalog cache by both business and outlet. Do not use a client-supplied outlet ID as authorization. Refresh the catalog after reconnect and discard the cached catalog when the staff session is revoked or expires.
