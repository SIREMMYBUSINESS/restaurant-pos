# Cloud KDS reconciliation for local-first kitchen events

## Flow

1. A waiter POS saves an offline order draft and a local kitchen ticket. The local hub delivers that ticket to the kitchen devices on the restaurant LAN. It remains a draft, not a cloud sale.
2. When connectivity returns, the order outbox submits the same operation ID to `POST /orders`. Only a successful server acceptance creates the cloud order and cloud station tickets.
3. The client links the local ticket to the accepted `order_id` and returned cloud `ticket_ids` using the local hub reconciliation route.
4. The client replays pending local status events through `FetchCloudKitchenStatusReconciler` and `POST /kds/reconcile-local-status`.
5. The local event is removed from IndexedDB only after the cloud endpoint acknowledges it. A network failure leaves the event queued for replay.

## Cloud API contract

Authenticated request body:

```json
{
  "event_id": "stable-local-event-uuid",
  "local_ticket_id": "local-hub-ticket-uuid",
  "order_operation_id": "accepted-order-operation-uuid",
  "expected_version": 2,
  "status": "ready",
  "cloud_ticket_ids": ["cloud-kitchen-ticket-id", "cloud-bar-ticket-id"]
}
```

The endpoint derives business, outlet, staff, role and registered device from the authenticated session. It verifies that the operation has a succeeded `create_order` sync record and that every supplied cloud ticket belongs to that accepted order. It validates the role transition and requires every station ticket to be at the expected predecessor state.

The ticket update is all-or-none across the supplied ticket set. Each local event is recorded in `kds_local_status_reconciliations` with a payload hash and a unique event/ticket key. Exact retries replay; reusing an event ID with changed content conflicts. A status divergence or concurrent cloud update returns 409 and deliberately leaves the local event queued for manual reconciliation. It never silently overwrites the cloud KDS state.

## Role policy

- Kitchen staff may reconcile queued → preparing and preparing → ready.
- Waiters may reconcile ready → served.
- Owners/managers may perform each normal forward transition.
- Cashiers cannot advance KDS status.
- Cancelled transitions remain outside this protocol.

## Migration and operational boundary

Migration `0006_kds_local_status_reconciliation.sql` adds the event ledger. It is included in repository CI schema validation but has **not** been applied to a hosted D1 database. No deployment, provisioning or production changes are included.
