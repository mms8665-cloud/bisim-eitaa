# Authentication Route Inventory

This inventory is based on the current `server/server.js` and the queue/audio handler modules. Update it whenever an API route is added, removed, or changes method/authentication behavior.

## Current routes in server.js

| Method | Route | Current access | Cookie migration requirement |
|---|---|---|---|
| GET | `/health` | Public | No session or CSRF; keep response minimal |
| GET | `/health/ready` | Public | No session or CSRF; do not expose secrets |
| GET | `/api/v1/status` | Public | No session or CSRF; retain only operational status |
| POST | `/api/v1/auth/eitaa` | Public signed Eitaa initData + exact HTTPS Origin validation | Issue HttpOnly cookie and return CSRF value only after successful validation |
| GET | `/api/v1/groups/discover` | Public | No session or CSRF |
| POST | `/api/v1/groups/:groupId/invites` | Bearer session | Cookie session + Origin + CSRF |
| POST | `/api/v1/invites/accept` | Bearer session | Cookie session + Origin + CSRF |
| POST | `/api/v1/groups/:groupId/requests/:requestId/decision` | Bearer session | Cookie session + Origin + CSRF |
| GET | `/api/v1/groups/:groupId/requests` | Bearer session | Cookie session; no CSRF for read-only request |
| POST | `/api/v1/groups/:groupId/requests` | Bearer session | Cookie session + Origin + CSRF |
| POST | `/api/v1/groups/:groupId/leave` | Bearer session | Cookie session + Origin + CSRF |
| GET | `/api/v1/groups/:groupId/removed-members` | Bearer session | Cookie session; no CSRF for read-only request |
| GET | `/api/v1/groups/:groupId/banned-members` | Bearer session | Cookie session; no CSRF for read-only request |
| POST | `/api/v1/groups/:groupId/members/:memberId/action` | Bearer session | Cookie session + Origin + CSRF |
| GET | `/api/v1/groups/:groupId/members` | Bearer session | Cookie session; no CSRF for read-only request |
| GET | `/api/v1/groups/mine` | Bearer session | Cookie session; no CSRF for read-only request |
| POST | `/api/v1/groups` | Bearer session | Cookie session + Origin + CSRF |
| POST | `/api/v1/me/delete` | Bearer session | Cookie session + Origin + CSRF; retain explicit confirmation |
| POST | `/api/v1/me/welcome-message` | Bearer session | Cookie session + Origin + CSRF; server enforces first-login eligibility and one-time delivery |
| GET | `/api/v1/me` | Bearer session | Cookie session; no CSRF for read-only request |
| GET | `/api/v1/me/notifications` | Bearer session | Cookie session; no CSRF for read-only request |
| POST | `/api/v1/me/notifications/:notificationId/read` | Bearer session | Cookie session + Origin + CSRF |
| POST | `/api/v1/auth/logout` | Bearer session | Cookie session + Origin + CSRF; revoke DB session and clear cookie |

## Prepared but not mounted routes

The queue HTTP handler defines these routes, but it is not mounted in `server.js`:

- `POST /api/v1/groups/:groupId/audio/queue`
- `GET /api/v1/groups/:groupId/audio/queue`
- `POST /api/v1/groups/:groupId/audio/queue/cancel`

When mounted behind cookie authentication, POST routes require Origin and CSRF validation. GET requires the authenticated session. The queue handler must receive the server-authenticated account; it must not trust an account ID supplied by the browser.

The audio turn HTTP handler is also not mounted. Its start, listen, renew, end, and token-issuance operations must be included in the same central authentication/CSRF policy before activation. Never expose LiveKit signing credentials or accept client-selected participant identity, room name, or role.

## Current CORS behavior observed in server.js

The existing server reflects configured Origin strings for its legacy Bearer flow, but it does not enable credentialed CORS, does not allow the future CSRF header, and does not enforce Origin/CSRF checks on the authenticated state-changing routes. The Eitaa login bootstrap route is now a deliberate exception: it independently rejects missing, duplicate, malformed, non-HTTPS, and untrusted Origin headers before reading the login body. Do not treat that single-route guard as global Origin/CSRF protection. Configured origin strings still need canonical validation as part of the full migration.

## Eitaa login is a deliberate cookie-authentication exception

`POST /api/v1/auth/eitaa` cannot pass through the normal cookie-session authenticator: a new user has no session cookie or session-bound CSRF value yet. Its safe migration sequence is separate:

1. Enforce the exact HTTPS Origin allowlist before reading the login body. `server/eitaa-bootstrap-origin.js` is now called directly by the live `/api/v1/auth/eitaa` route and rejects missing/duplicate/malformed/untrusted Origin headers. Its unit tests cover those cases. The general credentialed-CORS adapter remains separate and is not mounted.
2. Validate Eitaa's signed `initData` on the server using the configured Eitaa app token. Never trust a browser-supplied user ID or profile as authentication.
3. Create the database session only after successful initData validation.
4. Set the host-only HttpOnly/Secure session cookie and return only the session-bound CSRF value, expiry, and non-secret user profile. Never include the raw session token in JSON.
5. Do not require a pre-existing session cookie or CSRF header on this login route. All subsequent authenticated state-changing routes must use the normal cookie-session authenticator and CSRF validation.

This exception is not an Origin/CSRF bypass for authenticated routes. It is only the bootstrap path for creating a new authenticated session. `server/test/server.test.js` exercises missing and untrusted Origin against the live HTTP route, and the same suite covers signed/invalid initData behavior when PostgreSQL is not configured. `eitaa-bootstrap-origin.test.js` separately tests the pure policy helper, including duplicate Origin metadata. `server/http-postgres.integration.test.js` exercises successful login and session creation against PostgreSQL using the configured trusted Origin, and sends a raw TCP HTTP request with two Origin header lines to verify the live route rejects it with `400 origin_header_invalid` before session creation. A route-level HTTP test for the future cookie response, Set-Cookie attributes, and raw session-token non-disclosure remains outstanding; the current live endpoint intentionally still returns the legacy Bearer token.

## Migration invariants

1. Every route marked "Cookie session" must obtain identity only from the validated session cookie after migration.
2. Every state-changing route must reject missing/untrusted Origin and missing/invalid `X-CSRF-Token`.
3. CORS allowlisting is not a substitute for server-side Origin and CSRF validation.
4. Read-only GET routes must not mutate state. If a GET endpoint is later changed to mutate state, reclassify it and require CSRF.
5. The Eitaa login endpoint must validate signed initData server-side. Never accept a user ID from the request body as proof of identity.
6. Logout and account deletion must revoke the database session even if cookie clearing is also sent.
7. Do not mount queue/audio routes until the same central policy is applied and tested.
8. Keep this inventory synchronized with route-level integration tests. A route missing from the inventory is a migration blocker.

## Current status

The active API still uses Bearer tokens. Cookie and CSRF helpers are preparation only. No cookie authentication or CSRF enforcement is active. The queue and audio handlers remain unmounted.


## Prepared CORS policy helper (not mounted)

`server/credentialed-cors-policy.js` now contains a pure policy adapter for future credentialed CORS responses. It validates one exact allowlisted HTTPS Origin, checks preflight method/header requests, and returns exact-origin credentialed response headers. It is not imported by `server.js`; no preflight behavior or CORS response behavior has changed in the running API. The final API origin and Eitaa WebView cookie compatibility remain unresolved, so this helper must not be treated as an enabled CORS configuration. A separate `credentialed-cors-http-adapter.integration.test.js` now exercises the adapter through a real ephemeral Node HTTP server: allowed credentialed requests, preflight headers, and rejection of an untrusted Origin. This verifies the adapter's HTTP boundary only; it does not mean the adapter is mounted in production `server.js`. A new PostgreSQL-backed `cookie-session-http-postgres.integration.test.js` goes further by composing the adapter, cookie lifecycle, cookie authenticator, CSRF validation, logout revocation, and a real ephemeral Node HTTP listener. The test-only login endpoint creates a test session directly; it does not validate Eitaa initData and does not activate cookie authentication in production. The isolated `eitaa-cookie-login.js` service now prepares a future cookie-login response only after exact-Origin validation and signed Eitaa initData verification. Its PostgreSQL integration test verifies invalid Origin, invalid signatures, and invalid CSRF configuration create no session; valid login stores only a token hash, sets a host-only HttpOnly/Secure cookie, and returns a CSRF value without exposing the raw session token. This service is not mounted in `server.js`; the live login route remains unchanged.
The same PostgreSQL integration test now also sends requests through a real ephemeral Node HTTP listener that invokes this service from a test-only endpoint. It verifies actual incoming `rawHeaders` handling for missing/untrusted Origin, invalid signatures produce no cookie or new session, and a valid signed login returns the expected host-only HttpOnly/Secure cookie while the response body contains no raw token. This remains a test harness, not a mounted production endpoint; the live `/api/v1/auth/eitaa` route still uses the legacy Bearer response.


## Frontend call-site audit (verified against app.js)

The current frontend uses one shared `apiRequest(path, options)` helper for authenticated API calls, plus a separate direct `fetch()` for Eitaa login. First-login welcome delivery uses the shared helper and is only requested after the user grants Eitaa write access. The helper currently sends the in-memory Bearer token and sets `credentials: "omit"`; the direct login fetch also sets `credentials: "omit"` and reads `result.session.token`. No localStorage/sessionStorage token persistence was found in the audited client.

The following state-changing call sites were found in `app.js` and must all receive the in-memory CSRF value after the cookie migration. This list is a client-side cross-check against the server route table above:

| Frontend operation | Method | Route |
|---|---|---|
| Create group | POST | `/api/v1/groups` |
| Accept invite | POST | `/api/v1/invites/accept` |
| Member action (including role/status actions) | POST | `/api/v1/groups/:groupId/members/:memberId/action` |
| Leave group | POST | `/api/v1/groups/:groupId/leave` |
| Reissue invite to a removed member | POST | `/api/v1/groups/:groupId/invites` |
| Create invite for an entered Eitaa account | POST | `/api/v1/groups/:groupId/invites` |
| Create membership request | POST | `/api/v1/groups/:groupId/requests` |
| Approve/reject membership request | POST | `/api/v1/groups/:groupId/requests/:requestId/decision` |
| Logout | POST | `/api/v1/auth/logout` |
| Delete account | POST | `/api/v1/me/delete` |
| Send first-login welcome message | POST | `/api/v1/me/welcome-message` |

The two invite-creation UI flows share one server route; they are separate call sites, not separate endpoints. Read-only calls in the client use GET and do not need a CSRF header, but they must use the cookie session and `credentials: "include"` after migration.

The login call is not routed through `apiRequest()`. It is a direct POST to `/api/v1/auth/eitaa`; its migration must accept the Set-Cookie response and store only the returned CSRF value in memory. A change limited to `apiRequest()` would therefore leave login incomplete.

The private route migration matrix is method-specific: there are 16 private path patterns and 18 protected method/path combinations because `/api/v1/groups/:groupId/requests` supports both authenticated GET and CSRF-protected POST. Read-only GET routes still require a valid session and exact Origin, but not a CSRF token. Every POST mutation requires session + exact Origin + CSRF after migration.

The PostgreSQL-backed real-HTTP cookie-session integration test now exercises a test-only dispatch matrix for all 15 protected method/path combinations other than logout. It verifies that each GET succeeds with a valid cookie session and exact Origin without CSRF, each POST is rejected without CSRF and accepted with a valid session-bound token, and every entry rejects an untrusted Origin. The handlers in this matrix are test stubs: this does not execute the production `server.js` route handlers or mount the cookie guard. Logout continues to be tested separately through the shared logout service. The production Bearer routes remain unchanged.

The current `GET /api/v1/me` handler returns the profile identity (`id`, `firstName`, `username`) plus the database session `expiresAt` timestamp. The migration contract is now defined to preserve that response shape: the prepared central route guard validates the expiry and passes it separately as an ISO-8601 `sessionExpiresAt` value alongside the sanitized profile. A future `/me` handler may add that value to the response profile as `expiresAt`, but must never pass the raw session token to route code. This expiry timestamp is non-secret metadata and is not an authentication credential. The current frontend audit found no call to `/api/v1/me`; preserving the existing shape avoids an unnecessary compatibility break for external clients.

The frontend audit remains documentation only. `app.js` is unchanged and still uses the in-memory Bearer token. `server.js` now imports and calls the Eitaa bootstrap Origin guard before reading the login body; all other authentication behavior remains Bearer-based. The frontend audit was performed against app.js blob `35077323acbc99332d4a58f6684d8444fcf0a54d`; the current server.js blob is `21213e26f9f99891c8867854640bcb4bf8df8e31` on main.


## Prepared cookie logout service (not mounted)

`server/cookie-session-logout.js` now provides the shared logout operation for the future cookie-authenticated route. It accepts only POST, validates exactly one allowed HTTPS Origin, one session cookie, the session-bound CSRF header, and rejects method-override headers before database access. It revokes the hashed session token and then returns the same host-only HttpOnly/Secure cookie with `Max-Age=0`. Logout remains idempotent for a well-formed but already-revoked or unknown session, matching the current endpoint's behavior. Database failures return a generic 503 and do not claim success or clear the cookie.

Unit tests cover successful revocation, hashed-token use, secure cookie clearing, missing/invalid CSRF, untrusted Origin, non-POST requests, and database failure. The PostgreSQL + real-HTTP integration test now calls this shared service rather than duplicating logout policy in its test handler. The service remains deliberately unmounted in `server.js`; the active endpoint still uses Bearer authentication until all private routes and the frontend migrate together.

The route inventory test now also checks the current 14 Bearer-authenticated route handlers: 13 resolve the user through `findSessionUser`, while logout directly calls `revokeSession`. It checks that every documented mutating route is marked for cookie session + Origin + CSRF protection and that Eitaa bootstrap retains its separate exact-Origin exception.


## Prepared central cookie-session route guard (not mounted)

`server/cookie-session-route-guard.js` now exposes `createCookieSessionRouteGuard({ authenticate, sendJson })`. It delegates all cookie, exact-Origin, CSRF, and database-session validation to the existing cookie-session authenticator. A private route handler is invoked only after successful authentication and receives `{ request, response, user, sessionExpiresAt }`: `user` contains only the bounded profile identity, and `sessionExpiresAt` is a separately validated ISO-8601 timestamp. The raw session token is never passed to route code. Authentication exceptions, invalid identity objects, and missing/invalid expiry values fail closed with generic errors. The helper also constrains failure status codes and error identifiers before sending a response. It enforces the same identity field bounds as the database-backed authenticator (`id` non-empty and at most 128 characters, `firstName` at most 128 characters, and `username` null or at most 64 characters), so an alternate or malformed authenticator cannot pass an oversized profile to route code.

Unit tests cover factory validation, authorized dispatch, absence of token data in route context, validated expiry forwarding and rejection of malformed expiry, unauthenticated access, CSRF/Origin rejection, authentication exceptions, invalid identities, and missing handlers. The route-inventory test confirms the helper exists but is not imported by the active `server.js`. This is a prepared shared guard, not yet a replacement for the 14 legacy Bearer checks. It must be integrated into every private route in one reviewed server migration, together with cookie login, CORS, logout, CSRF, and frontend changes.
