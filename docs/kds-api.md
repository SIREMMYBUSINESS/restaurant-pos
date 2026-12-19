# Kitchen Display System API

## Queue read

### `GET /kds/tickets`

Requires an authenticated staff session with the `owner`, `manager`, `kitchen`, or `waiter` role. Business and outlet scope are derived from the session.

Query parameters:
- `station`: optional `kitchen`, `bar`, or `other`.
- `status`: optional comma-separated status filter. Defaults to `queued,preparing,ready`.
- `limit`: optional integer from 1 to 50 (default 40).
- `cursor_created_at` and `cursor_id`: supply both to continue the ascending `(created_at,id)` cursor.

The response includes order number/type/notes/table, ticket state and timestamps, line names/quantities/notes, and modifier snapshots. Ticket and child lookups are bounded below D1's 100-bind-parameter limit. A non-null `next_cursor` contains the final ticket's `created_at` and `id`.

## Ticket state

### `PATCH /kds/tickets/:ticketId/status`

Request: `{ "status": "preparing" | "ready" | "served" }`.

Allowed transitions:
- `queued -> preparing`: kitchen, owner, manager.
- `preparing -> ready`: kitchen, owner, manager.
- `ready -> served`: waiter, owner, manager.

There is no KDS cancellation transition. Cancellation/voiding must be a separate authorized order workflow. Terminal `served` and `cancelled` tickets cannot be advanced.

The update uses a compare-and-set predicate on the previously read status. A concurrent loser receives HTTP 409. The audit insert is in the same D1 batch and conditional on the exact state update timestamp, so a losing compare-and-set does not produce a false audit event.

## Delivery and recovery

This API provides durable polling and cursor-based catch-up. It does not add WebSockets, push events, client polling cadence, browser offline storage, or an IndexedDB outbox. Clients should refresh from the last cursor after reconnect and treat the server as authoritative for ticket state.
