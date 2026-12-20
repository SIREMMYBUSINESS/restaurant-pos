# KDS saved-order amendment consumption

## API response contract

The authenticated `GET /kds/tickets` feed now returns two additive fields:

- `ticket.corrections`: ordered amendment events whose `ticket_id` matches that ticket.
- `ticket.order.corrections`: order-level amendment events (`ticket_id IS NULL`) for the same accepted order.

Each correction includes its immutable event ID, amendment ID, event index, kind, affected order-line ID when applicable, parsed before/after snapshots, and creation timestamp. Empty collections are returned when no corrections exist. Existing `lines` remain the original ticket-line projection and are not rewritten by this feature.

## Isolation and ordering

The event query is constrained by the authenticated principal's business and outlet and by the current paginated ticket/order IDs. Events for other outlets, businesses, orders, and tickets are not returned. Results are ordered by creation time, amendment ID, event index, and event ID. The API does not infer current state by rewriting historical ticket lines.

Order-level corrections are repeated in the `order.corrections` object for each station ticket belonging to that order. Consumers should render them as order-wide notices, not as duplicate line instructions.

## Scope

This is a read-only KDS consumer slice. It does not create amendments, execute migrations, mutate tickets, change payment/receipt state, or enable offline PIN authorization. Transactional amendment submission remains a separate follow-up.


## KDS correction display contract

The feed now supplies a stable presentation label for every correction: `ADDED` for new lines, `CANCELLED` for removed lines, `EDITED / CORRECTED` for quantity/modifier/preparation-note changes, and `ORDER UPDATED` for order-level details. Each event also includes the responsible staff user, display name, current recorded role, and PIN authorization timestamp. Consumers must retain the original ticket line and show the before/after snapshots as a delta; a removed item must never disappear silently or cancel the entire order.
