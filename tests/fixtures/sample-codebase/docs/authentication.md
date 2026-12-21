# Authentication and token rotation

## Access-token validation

API requests pass through `requireAuthentication`. The middleware extracts the
Bearer value and calls `validateAccessToken`, which verifies the signature
through an injected verifier and checks issuer, audience, expiry, subject,
session identifier, and the `token_use: access` claim.

## Refresh-token validation

Refresh credentials are opaque, single-use values. `validateRefreshToken`
hashes the presented value, loads its server-side record, and rejects missing,
revoked, expired, or already-consumed records. `rotateRefreshToken` marks the
old record consumed in the same storage operation that inserts the replacement.

## Session restoration

`restoreUserSession` validates a still-current access credential first. When it
is expired, the function invokes `refreshAccessToken`, persists the rotated
refresh credential, and returns the restored session. Any refresh failure clears
both credentials rather than leaving a partially authenticated browser state.
