# Session Cookie Migration Plan

## Current state

The API currently issues a random bearer session token from `POST /api/v1/auth/eitaa`. The browser client sends it in the `Authorization: Bearer` header. The database stores only its SHA-256 hash. This remains the active authentication contract until the migration is deployed and tested.

## Cookie helper added

`server/session-cookie.js` provides:

- `serializeSessionCookie(token)`: creates a host-only `__Host-bisim_session` cookie with `Path=/`, `HttpOnly`, `Secure`, and `SameSite=None` by default.
- `serializeClearedSessionCookie()`: expires the same cookie with matching attributes.
- `readSessionCookie(cookieHeader)`: reads exactly one valid cookie and rejects duplicate session-cookie names.

The helper is deliberately not wired into `server.js`. It does not change login, logout, session lookup, CORS, or CSRF behavior by itself.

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
