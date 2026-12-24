# Authentication Route Inventory

This inventory is based on the current `server/server.js` and the queue/audio handler modules. Update it whenever an API route is added, removed, or changes method/authentication behavior.

## Current routes in server.js

| Method | Route | Current access | Cookie migration requirement |
|---|---|---|---|
| GET | `/health` | Public | No session or CSRF; keep response minimal |
| GET | `/health/ready` | Public | No session or CSRF; do not expose secrets |
| GET | `/api/v1/status` | Public | No session or CSRF; retain only operational status |
| POST | `/api/v1/auth/eitaa` | Public Eitaa initData validation | Exact Origin policy; issue HttpOnly cookie and return CSRF value only after successful validation |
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
| GET | `/api/v1/me` | Bearer session | Cookie session; no CSRF for read-only request |
| POST | `/api/v1/auth/logout` | Bearer session | Cookie session + Origin + CSRF; revoke DB session and clear cookie |

## Prepared but not mounted routes

The queue HTTP handler defines these routes, but it is not mounted in `server.js`:

- `POST /api/v1/groups/:groupId/audio/queue`
- `GET /api/v1/groups/:groupId/audio/queue`
- `POST /api/v1/groups/:groupId/audio/queue/cancel`

When mounted behind cookie authentication, POST routes require Origin and CSRF validation. GET requires the authenticated session. The queue handler must receive the server-authenticated account; it must not trust an account ID supplied by the browser.

The audio turn HTTP handler is also not mounted. Its start, listen, renew, end, and token-issuance operations must be included in the same central authentication/CSRF policy before activation. Never expose LiveKit signing credentials or accept client-selected participant identity, room name, or role.

## Current CORS behavior observed in server.js

The existing server reflects only exact configured Origin strings, but it does not enable credentialed CORS, does not allow the future CSRF header, and does not reject missing Origin on state-changing requests. Configured origin strings are not currently validated as canonical HTTPS origins. Treat this as a migration blocker: do not simply add credentialed CORS headers without also enforcing the Origin and CSRF checks described below.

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

`server/credentialed-cors-policy.js` now contains a pure policy adapter for future credentialed CORS responses. It validates one exact allowlisted HTTPS Origin, checks preflight method/header requests, and returns exact-origin credentialed response headers. It is not imported by `server.js`; no preflight behavior or CORS response behavior has changed in the running API. The final API origin and Eitaa WebView cookie compatibility remain unresolved, so this helper must not be treated as an enabled CORS configuration.
