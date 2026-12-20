# Online saved-order amendment acceptance — implementation boundary

Status: online PIN reauthorization primitive only. The amendment route remains disabled and is not implemented by this change.

## Implemented in this slice

- Re-verifies the current staff PIN using the existing PBKDF2-HMAC-SHA-256 (600,000 iteration) verifier.
- Reloads the staff role, active status, outlet access, and device revocation state from the database. A stale role in an existing bearer session cannot authorize a correction.
- Requires a device-bound authenticated session.
- Uses a device/staff/outlet-scoped digest key in the existing persistent `auth_login_attempts` table.
- Applies five-failure / 15-minute lockout and clears the lock after successful verification.
- Does not store the submitted PIN, expose a PIN hash, or create an offline verifier.

## Deliberately not enabled

This module is a server-side authorization primitive for the next endpoint. No order is amended by this change. The route must call this function for each correction and then, in one atomic D1 batch, validate the order revision and scope, recompute pricing from current catalog data, append the immutable amendment ledger row, update the order projection and dependent order-line/modifier/tax/KDS rows, and append audit evidence.

Before route implementation, the dependent KDS projection behavior must be specified and tested. Existing cloud kitchen tickets reference order-line IDs; replacing lines without reconciling those references risks orphaned or misleading kitchen work. The endpoint must also reject paid/voided orders, recorded payments, and issued receipts. No offline PIN authorization, waiter UI integration, scheduler activation, migration execution, or deployment is included.
