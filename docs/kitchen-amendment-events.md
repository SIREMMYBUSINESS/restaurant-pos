# Kitchen amendment event ledger

## Purpose

Saved-order corrections must not rewrite the original kitchen ticket or its line identities. The new `kitchen_amendment_events` table records the kitchen-facing delta emitted by a later accepted order amendment. It is an append-only ledger linked to the immutable `order_amendments` record.

## Event contract

- `line_added`: references the new accepted order line; no before snapshot, required after snapshot.
- `line_removed`: references the existing order line; required before snapshot, no after snapshot.
- `quantity_changed`, `modifiers_changed`, `line_note_changed`: reference the affected order line and carry both snapshots.
- `order_details_changed`: carries before/after snapshots without a ticket or line reference.
- Every event is scoped to the same business, outlet, order and amendment row.
- The event ledger rejects updates and deletes. Corrections are represented by new events in later amendments.

## KDS invariants

- Existing `kitchen_ticket_lines` rows are not rewritten or deleted by this ledger.
- A line addition is represented by a kitchen event, not by silently inserting the line into an old ticket. The future amendment transaction must route it to a matching station ticket (creating a new ticket when needed) and emit the event atomically.
- A removal or quantity/modifier/note correction is a delta for kitchen staff. It does not erase what the kitchen originally received.
- The KDS read API/UI must display these events as correction instructions, ordered by creation time and event index. That consumer is intentionally not part of this schema-only slice.
- An amendment and all its kitchen events must be committed in the same D1 batch as the order revision/projection update. No event is emitted for a rejected or replay-conflicting amendment.

## Explicitly not enabled

This migration adds no route, does not authorize offline PINs, does not change order projections, does not mutate payments/receipts, and does not run against any hosted database. Paid/voided/receipted-order rejection, authoritative repricing, KDS event consumption and waiter UI wiring remain requirements for the later endpoint slice.
