# Session Cookie Migration Plan

## Current state

The API currently issues a random bearer session token from `POST /api/v1/auth/eitaa`. The browser client sends it in the `Authorization: Bearer` header. The database stores only its SHA-256 hash. This remains the active authentication contract until the migration is deployed and tested.

## Cookie helper added

`server/session-cookie.js` provides:

- `serializeSessionCookie(token)`: creates a host-only `__Host-bisim_session` cookie with `Path=/`, `HttpOnly`, `Secure`, and `SameSite=None` by default.
- `serializeClearedSessionCookie()`: expires the same cookie with matching attributes.
- `readSessionCookie(cookieHeader)`: reads exactly one valid cookie and rejects duplicate session-cookie names.

The helper is deliberately not wired into `server.js`. It does not change login, logout, session lookup, CORS, or CSRF behavior by itself.

## CSRF and Origin helper preparation

`server/csrf-protection.js` provides two isolated helpers, but they are not yet called by the API:

- `createCsrfToken(sessionToken, secret)` derives a 43-character HMAC-SHA256 value bound to one session. The secret must be server-only and at least 32 UTF-8 bytes.
- `verifyCsrfToken(sessionToken, candidate, secret)` verifies the value with a constant-time comparison.
- `isAllowedOrigin(origin, allowedOrigins)` accepts only an exact canonical HTTPS origin from an explicit allowlist. Missing, opaque, malformed, HTTP, and lookalike origins fail closed.
- The browser header name is `X-CSRF-Token`.

After cookie migration, the login response should expose only the CSRF value to JavaScript; the session token itself must be delivered only through the HttpOnly cookie. The frontend should keep the CSRF value in memory and attach it to every state-changing cookie-authenticated request. The API must validate both the exact Origin and the CSRF value against the session cookie. Do not put either token in a URL.

Changing the CSRF secret invalidates the CSRF values for existing sessions and requires clients to obtain fresh values. Keep the secret stable and private; do not commit it or put it in frontend configuration.

These helpers are preparation only. They do not issue cookies, authenticate requests, enforce Origin checks, or block CSRF until they are deliberately integrated and tested across every state-changing route.

## Verified current implementation details

The current session repository creates a 32-byte random Base64URL token and stores only its SHA-256 hash. The database session expires after exactly seven days. The future cookie Max-Age must not exceed the remaining database session lifetime; the current cookie helper's seven-day default is only a serialization default, not permission to extend a session.

The current `server.js` CORS behavior is not cookie-ready:

- It reflects an Origin only when the exact string is present in `ALLOWED_ORIGINS`.
- It does not send `Access-Control-Allow-Credentials: true`.
- It currently allows only `Content-Type, Authorization`, not `X-CSRF-Token`.
- It does not reject a missing Origin for state-changing requests.
- It accepts configured allowlist strings without validating that each is a canonical HTTPS origin.

These are observations about the current code, not claims that cookie authentication is enabled. Keep the existing Bearer flow unchanged until the final origin topology is known and the complete CORS/Origin/CSRF policy is implemented and tested.

## Required deployment decisions

Before enabling cookies, record the final HTTPS API origin and the exact HTTPS frontend origins. Do not use wildcard origins with credentialed requests.

For a cross-origin frontend/API deployment, the server must:

1. Set `Access-Control-Allow-Origin` to the exact allowed request origin.
2. Set `Access-Control-Allow-Credentials: true` and `Vary: Origin`.
3. Permit only required methods and headers, including the chosen CSRF header.
4. Reject state-changing requests with a missing or untrusted `Origin`.
5. Require a CSRF defense for state-changing cookie-authenticated requests; `HttpOnly` alone does not prevent CSRF.
6. Read the session only from the cookie after migration; never accept a user ID, role, participant identity, or room name from client input.
7. Clear the cookie on logout and revoke the corresponding database session.

The `__Host-` prefix requires HTTPS, `Secure`, `Path=/`, and no `Domain` attribute. The cookie is scoped to the API host, not shared with the frontend host.

## Eitaa WebView compatibility gate

The default `SameSite=None` is needed for a genuinely cross-site frontend/API arrangement, but embedded WebViews may restrict third-party cookies. Before removing bearer authentication, test login, page refresh, API requests, logout, and revoked-session behavior inside the actual Eitaa Android WebView.

If third-party cookies are unavailable or unreliable, prefer a same-site HTTPS deployment/reverse-proxy arrangement over weakening cookie attributes or falling back to browser storage.

## Migration order

1. Provision the production API host, TLS certificate, and final API origin.
2. Configure exact frontend origins and credentialed CORS.
3. Add cookie issuance to successful Eitaa login while keeping a controlled migration path for existing clients.
4. Add cookie-based session lookup and CSRF validation to every authenticated route, including group, membership, invite, queue, and audio routes.
5. Add logout cookie clearing and database revocation.
6. Update the frontend to use credentialed requests and remove token persistence/Authorization headers.
7. Verify the full flow in Eitaa WebView and ordinary supported browsers.
8. Only after these checks, enable the queue routes. Audio routes remain separately gated on LiveKit deployment and revocation/reconnect tests.

## Current status

This document and the cookie helper are preparation only. No cookie is currently issued or read by the running API. Queue and audio handlers remain unmounted, and production audio is not enabled.

## Isolated request-security policy helper

`server/request-security-policy.js` now exports `evaluateCookieRequestSecurity(...)` as a pure policy function for a future HTTP adapter. It:

- Allows only the explicit method set: GET, HEAD, OPTIONS, POST, PUT, PATCH, DELETE.
- Requires exactly one canonical HTTPS Origin that exactly matches the configured allowlist.
- Rejects duplicate Origin/CSRF header counts and any method-override header.
- Requires a valid session-bound CSRF token for POST, PUT, PATCH, and DELETE.
- Fails closed when the session token or CSRF secret is missing/invalid.

The adapter must count headers from Node's `request.rawHeaders`; normalized `request.headers` alone is not sufficient for detecting duplicates. The helper does not parse cookies, authenticate a database session, issue CORS headers, or inspect a live HTTP request. It is not imported by `server.js` and does not change current Bearer authentication.

Unit tests were added in `server/request-security-policy.test.js`, and the backend syntax-check script includes both new files. The follow-up adapter and corrected tests were verified by GitHub Actions run `51610515137`: Node.js 24 and 26 both passed backend/PostgreSQL tests, syntax checks, Docker Compose validation, and production API container build. This confirms the code/tests in that run, not a deployed or active security control.


## Isolated cookie HTTP request adapter

`authorizeCookieHttpRequest(request, { allowedOrigins, csrfSecret })` is now exported from `server/request-security-policy.js`. It adapts a Node.js IncomingMessage into the existing pure policy check:

- Counts Origin, CSRF, Cookie, and method-override headers from `request.rawHeaders`.
- Requires exactly one Cookie header and exactly one valid `__Host-bisim_session` cookie value.
- Rejects duplicate Cookie headers and duplicate session-cookie names.
- Requires a trusted Origin for every accepted request and CSRF for state-changing methods.
- Returns the session token only to its server-side caller after policy checks pass; the caller must still validate it against the database with `findSessionUser()`.

The adapter is not mounted or imported by `server.js`. It does not set CORS headers, issue cookies, query the database, or change Bearer authentication. Preflight handling and production Origin/CORS configuration remain separate deployment work. Tests cover valid requests, missing/duplicate cookie headers, malformed cookies, and the underlying policy.


## Isolated cookie session database authenticator

`server/cookie-session-auth.js` now exports `createCookieSessionAuthenticator(pool, options)`. The returned async request authenticator:

- Calls `authorizeCookieHttpRequest` first, so malformed/duplicate security headers, untrusted Origin, invalid cookie, and missing/invalid CSRF are rejected before database access.
- Resolves the cookie token through the existing `findSessionUser` repository method. The repository hashes the token before querying and only returns non-revoked, unexpired sessions.
- Returns the authenticated user and database expiry, but never returns the raw session token.
- Converts lookup failures and malformed database rows into generic unavailable results without exposing database errors.
- Is covered by `cookie-session-auth.test.js`, included in the server syntax checks and `npm run test:security`.

This is still an isolated adapter only. It is not imported by `server.js`, no cookie is issued or read by the live API, the frontend continues using its in-memory Bearer token, and the current CORS behavior is unchanged. Do not mount it until the final API/frontend origins, credentialed CORS and preflight handling, Eitaa Android WebView cookie behavior, login/logout cookie lifecycle, and every authenticated route have been tested together.


## Isolated cookie login/logout response lifecycle

`server/cookie-session-lifecycle.js` now exports:

- `buildSessionCookieLoginResult(session, { csrfSecret, sameSite, now })`: creates the `Set-Cookie` value and session-bound CSRF value for a database session.
- `buildSessionCookieLogoutHeader({ sameSite })`: creates the matching secure cookie-clearing header.

The login helper calculates `Max-Age` from the remaining `expiresAt` returned by PostgreSQL, rounds down to whole seconds, rejects expired/almost-expired sessions, and caps the cookie lifetime at seven days. It does not trust or extend the session using a client-provided lifetime. Its return object contains the cookie header, CSRF token, database expiry, and bounded lifetime, but never returns the raw session token. The logout helper clears the same `__Host-` cookie with matching `Path`, `HttpOnly`, `Secure`, and `SameSite` attributes.

Tests cover remaining-lifetime calculation, the seven-day cap, expired sessions, malformed values, CSRF configuration, and logout attributes. Both files are included in `npm run check` and `npm run test:security`.

This remains preparation code only: `server.js` does not call these helpers, login still returns a Bearer token, logout still revokes Bearer sessions, and no cookie is issued or cleared by the running API. Production integration remains blocked on the final HTTPS API origin, CORS/preflight and Origin enforcement, and real Eitaa Android WebView cookie testing.


## Isolated credentialed CORS policy

`server/credentialed-cors-policy.js` exports `evaluateCredentialedCorsRequest(request, { allowedOrigins })` for a future HTTP integration. It requires exactly one canonical HTTPS Origin from the explicit allowlist, reflects only that exact origin, and returns `Access-Control-Allow-Credentials: true` with `Vary: Origin`; it never emits a wildcard origin. For preflight it checks exactly one requested method, limits methods to the current API's GET/POST set, and accepts only the explicit Content-Type, Authorization, and X-CSRF-Token request headers. Duplicate/malformed Origin or preflight headers, untrusted origins, unsupported methods, and unapproved request headers fail closed. It reads raw header pairs to detect duplicates and does not write to the response itself.

Tests cover credentialed headers, valid preflight, wildcard/untrusted/missing/duplicate Origin, disallowed methods/headers, and malformed preflight. The module and tests are included in `npm run check` and `npm run test:security`.

This policy is not wired into `server.js`; current CORS behavior remains unchanged. It is not proof of production CORS readiness: the final API/frontend origins are unknown, and the complete server preflight/response integration still needs route-level tests plus real Eitaa WebView verification.

## Cookie session flow integration test

`server/cookie-session-flow.integration.test.js` composes the existing isolated helpers in one end-to-end-style test using an in-memory database adapter:

- Builds the login cookie and session-bound CSRF value from a database expiry.
- Validates a credentialed CORS preflight for the POST request.
- Runs the cookie authenticator against the session repository query contract.
- Confirms the authenticated user is returned without exposing the raw session token.
- Revokes the session through the existing repository method and confirms the same cookie can no longer authenticate.
- Verifies the logout cookie has matching secure clearing attributes.
- Separately confirms untrusted Origin and missing CSRF are rejected before database access.

The integration test is included in `npm run check` and `npm run test:security`. It validates composition of the helper modules, not the live HTTP server: `server.js` remains unchanged, Bearer login/logout remain active, and no cookie or credentialed CORS policy is enabled in production. Real PostgreSQL, actual HTTP response/header behavior, final deployment origins, and Eitaa Android WebView third-party-cookie compatibility remain outstanding gates.


## Credentialed CORS HTTP adapter (prepared, not mounted)

`server/credentialed-cors-http-adapter.js` applies the pure CORS policy to a Node HTTP response:

- Allowed non-preflight requests receive exact-origin credentialed CORS headers and continue to the route handler.
- Valid preflight requests receive an empty `204` response.
- Rejected requests receive a small JSON error response and never receive an allow-origin header.
- Preflight responses vary on Origin, requested method, and requested headers so shared caches do not reuse an incompatible preflight result.

The adapter is covered by dedicated tests and included in syntax/security checks. It is not imported by `server.js`; existing Bearer authentication and current CORS behavior remain unchanged. Do not mount it globally: cookie-authenticated routes must be integrated deliberately after the final HTTPS origins and Eitaa WebView cookie behavior are confirmed.


## Frontend authentication audit (verified against `app.js`)

The current browser client does not persist the bearer token in `localStorage` or `sessionStorage`:

- `sessionToken` is a module-local in-memory variable and is cleared on logout, account deletion, or an invalid-session response.
- `apiRequest()` adds `Authorization: Bearer ...` when a token exists and currently sets `credentials: "omit"`.
- Initial Eitaa login is a separate `fetch()` call to `/api/v1/auth/eitaa`; it also uses `credentials: "omit"` and reads `result.session.token`.
- Logout and all authenticated API calls currently depend on the in-memory bearer token. A page reload therefore requires the Eitaa login handoff again.

For a future cookie migration, both fetch paths must be changed deliberately: login must accept the HttpOnly Set-Cookie response and retain only the returned CSRF value in memory; authenticated requests must use `credentials: "include"`; state-changing requests must attach `X-CSRF-Token`; and logout must clear the cookie while revoking the same database session. Do not partially switch only `apiRequest()`: the direct login fetch and every mutating route must move as one tested change.

This audit is documentation only. No frontend code or active authentication behavior was changed.
