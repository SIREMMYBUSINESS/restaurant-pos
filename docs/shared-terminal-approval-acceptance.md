# Shared-terminal waiter-to-manager approval acceptance

**Status:** Test plan only. No production enablement or device test is implied by this document.

## Required equipment and topology

- One Android POS terminal with the app installed and securely paired to the restaurant hub.
- One separate kitchen display terminal on the same restaurant LAN/Wi-Fi.
- One local hub host with the supported HTTPS certificate and stable LAN hostname.
- Two distinct staff accounts: an active waiter/cashier and an active owner/manager with outlet access.
- A test outlet with a disposable open, unpaid order and a catalog item/modifier suitable for correction.

Record device make/model, Android version, app build SHA, hub version, network topology, and test date before execution. Do not use production orders or real customer data.

## Acceptance sequence

1. **Pairing and identity**
   - Pair the POS terminal to the hub and sign in as waiter.
   - Confirm the staff session is device-bound and remains the waiter session throughout manager approval.
   - Confirm the kitchen display is paired to the same hub and receives local kitchen events.

2. **Online proposal**
   - Create an eligible saved order and send a correction proposal.
   - Confirm the order revision, order lines, totals, tax, payment state, and authoritative KDS ticket remain unchanged while the proposal is awaiting a manager.
   - Confirm the proposal appears in the manager queue with requester, order/revision, reason, expiry, and before/after details.

3. **Manager approval**
   - Enter the manager's own staff ID and fresh PIN on the same POS terminal.
   - Confirm the manager PIN input is cleared after queue verification.
   - Approve one proposal with a fresh PIN.
   - Confirm the waiter bearer token and staff identity are unchanged and the waiter can continue working.
   - Confirm the server commits exactly one amendment and emits the expected KDS correction event.
   - Confirm the kitchen display shows the original ticket plus an attributed ADDED, CANCELLED, EDITED / CORRECTED, or ORDER UPDATED delta; it must not silently erase original kitchen work.

4. **Manager rejection**
   - Submit a second proposal and reject it with a reason and a fresh manager PIN.
   - Confirm the proposal becomes REJECTED and the order, payment, receipt, inventory, and KDS state remain unchanged.

5. **Offline submission and reconnect**
   - Disable WAN/API connectivity while keeping the POS app open.
   - Submit a correction proposal and confirm it remains visibly PENDING SYNC on the device; no cloud order or KDS mutation occurs.
   - Restore connectivity and dispatch a reconnect/resume by bringing the app back to the foreground.
   - Confirm automatic retry sends the exact same proposal UUID and payload; server replay must return the same proposal rather than create a duplicate.
   - Confirm the UI advances to AWAITING MANAGER only after a successful server response.
   - Repeat with a server validation error and confirm automatic retry pauses rather than endlessly resubmitting a stale/invalid proposal.

6. **Failure and security**
   - Test expired and stale proposals, invalid PIN, lockout, self-approval, inactive manager, revoked requester device/session, and network loss during approve/reject.
   - Confirm no PIN, PIN hash, reusable proof, or manager bearer token appears in IndexedDB, browser storage, logs, or request diagnostics.
   - Confirm duplicate approve/reject requests cannot create duplicate amendment or KDS events.

## Pass criteria

- All online/offline state transitions match the server's acknowledged state.
- Waiter identity/session remains unchanged during manager proof and decision.
- Proposal replay is idempotent by the original UUID and payload.
- Only accepted manager approval changes the order and authoritative KDS.
- The kitchen display retains original ticket context and shows correction attribution.
- No payment or receipt is created by proposal submission or approval.

## Not yet validated

This checklist is not evidence that physical devices, LAN discovery, HTTPS certificates, hub replication, or production operations have passed. Execute and record the checklist on the actual selected devices before enabling the workflow in a live restaurant.

## Frontend behaviour covered by automated checks

- KDS correction entries render human-readable ADDED, CANCELLED, EDITED / CORRECTED, and ORDER UPDATED details with staff attribution and timestamp; they do not expose raw JSON snapshots.
- The KDS refreshes automatically every 15 seconds while visible and refreshes again when connectivity returns or the app resumes. The manual refresh control remains available.
- Waiter correction reason and owner/manager PIN entry use visible, labelled fields rather than browser prompt dialogs.
- Same-terminal manager approval/rejection updates the local proposal outbox when the corresponding proposal originated on that terminal, so the waiter view does not continue to show AWAITING MANAGER after a recorded decision.
- The manager review shows the current order total and explicitly states that the final total and tax are recalculated server-side if approved; approval does not record payment.
- Initial proposal submission and reconnect retries share the same response classification: permanent 4xx validation failures become BLOCKED; timeout, throttling, and server failures remain retryable.

These are code/test checks, not proof of visual rendering on a particular Android device. Physical-device acceptance below is still required.
