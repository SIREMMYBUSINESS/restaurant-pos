# Paired cloud POS configuration

The local hub can provide the cloud POS API address and business slug as part of
its one-time pairing exchange. Configure both environment variables on the
trusted local hub process:

- `POS_API_BASE_URL`: HTTPS origin/base URL of the restaurant POS API. HTTP is
  accepted only for loopback development.
- `POS_BUSINESS_SLUG`: lowercase business slug used by the PIN sign-in API.

The hub refuses startup when only one variable is configured or when the values
are invalid. The values are returned by the pairing exchange and stored in the
same native OS secure-storage record as the hub credential. They are connection
configuration, not secrets. The bearer credential remains protected by the
native keystore/keychain; there is no browser-storage fallback.

After pairing, the sign-in screen displays the configured business, outlet and
API address and no longer asks the operator to re-enter the API URL or business
slug. The outlet and device label are populated from the paired-device record.

Staff authentication still uses the existing 6–12 digit PIN endpoint and
requires a staff ID. This change deliberately does not add an unauthenticated
staff directory: the current API has no secure pre-authentication trust
relationship with the local hub, so exposing staff names and IDs before login
would disclose a tenant roster. A staff-name picker needs a separately designed
bootstrap credential/authorization mechanism before it can safely replace the
staff ID field.

If the hub has no cloud configuration, pairing can complete but the POS will
not proceed to sign-in. Configure both variables on the hub and pair the device
again. No cloud API call, migration or deployment is performed by pairing.
