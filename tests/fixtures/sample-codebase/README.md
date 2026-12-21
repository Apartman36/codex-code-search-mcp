# Northstar sample application

This deterministic fixture models a small application with authentication,
session restoration, and resilient HTTP calls. It intentionally contains
similar names in unrelated modules so retrieval tests must rank by context,
not merely by token overlap.

## Authentication flow

`requireAuthentication` extracts a bearer credential and delegates access-token
claims checks to `validateAccessToken`. Expired access credentials are never
accepted by the middleware.

At browser startup, `restoreUserSession` first checks the current access token.
If that token has expired, it calls the authentication implementation of
`refreshAccessToken`, which validates and rotates the one-time refresh token.
The storage module also exports a function called `refreshAccessToken`; that
unrelated duplicate refreshes a cloud-storage upload credential.

## Retry behavior

`requestWithRetry` retries temporary server failures and HTTP 429 responses.
It honors `Retry-After`; otherwise it uses capped exponential backoff with full
jitter so multiple clients do not retry in lockstep.

All token strings in this fixture are synthetic examples. There are no usable
credentials or private keys in this repository.
