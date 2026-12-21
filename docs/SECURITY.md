# Security Notes

## Authentication Migration

Existing access tokens without `tokenVersion` are accepted only when the
authenticated user currently has `tokenVersion` equal to `0`. Logout and password
change increment `tokenVersion`, revoking older access tokens. Refresh tokens
are stored as SHA-256 hashes. Legacy raw `refreshToken` values are no longer
accepted; users with a legacy token must log in again.

Set `JWT_ISSUER` and `JWT_AUDIENCE` consistently across API instances and
invalidate existing tokens before changing either value. Configure
`ACCESS_TOKEN_EXPIRY`, `REFRESH_TOKEN_EXPIRY`, `CSRF_SECRET`,
`CORS_ORIGINS`, `TRUST_PROXY_HOPS`, and `COOKIE_DOMAIN` per environment.

Cookie authentication requires a CSRF token issued by `GET /api/v1/csrf-token`
and the `X-CSRF-Token` header on state-changing requests. Bearer-token API
clients do not require the CSRF header.

## HLS Cache Compatibility

Published HLS playlists and segments use short cache lifetimes. Unpublished
artifacts are never publicly delivered and carry `private, no-store`.
