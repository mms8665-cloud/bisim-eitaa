# Bisim Eitaa API foundation

This folder contains a minimal Node.js HTTP service, Eitaa launch-data verification, PostgreSQL connectivity, persistent bearer-session foundations, and an explicit SQL migration runner.

## Requirements
- Node.js 20 or newer
- PostgreSQL 14 or newer when database-backed features are enabled

## Run locally
```sh
npm install
npm run check
npm test
npm run migrate
npm start
```

Run `npm run migrate` only after setting a valid private `DATABASE_URL`. Migrations are applied in filename order, recorded in `schema_migrations`, protected by a PostgreSQL advisory lock, and each file is executed in its own transaction. Already-applied migration files are skipped.

## Endpoints
- `GET /health`: process liveness; does not imply the database is available.
- `GET /health/ready`: runs `SELECT 1` and returns 503 if PostgreSQL is not configured or unavailable.
- `GET /api/v1/status`: reports configured foundations without exposing credentials.
- `POST /api/v1/auth/eitaa`: verifies signed Eitaa `initData`; when PostgreSQL is available, creates a seven-day session and returns its bearer token once.
- `GET /api/v1/me`: returns the identity associated with a valid, unexpired session.
- `POST /api/v1/auth/logout`: revokes the presented session.
- `GET /api/v1/groups/mine`: returns the single group originally created by the authenticated Eitaa account, or `null` when the account has not created one.
- `GET /api/v1/groups/:groupId/members`: returns the active group roster only to an authenticated account that is itself an active member of that group.
- `POST /api/v1/groups/:groupId/invites`: issues a seven-day, single-use invitation for one specified Eitaa account. Only active group owners and deputies may create invitations; the raw random token is returned once and only its SHA-256 hash is stored.
- `POST /api/v1/invites/accept`: accepts an invitation for the authenticated Eitaa account only. Forwarded links, expired/used invitations, banned users, and full groups are rejected.
- `POST /api/v1/groups/:groupId/requests`: creates one pending join request for the signed-in user in approval/public groups; private groups remain invite-only.
- `GET /api/v1/groups/:groupId/requests`: lists pending requests for active group owners and deputies.
- `POST /api/v1/groups/:groupId/requests/:requestId/decision`: allows an active owner or deputy to approve/reject a request. Approval checks the 20-member capacity and adds the applicant as a normal member.
- `POST /api/v1/groups`: creates one group for the authenticated Eitaa account. Requires a valid bearer session; accepts only `name`, `category`, and `visibility`. Returns 409 when that account has already created a group. The owner membership and group row are committed in one database transaction.

For authenticated endpoints, send `Authorization: Bearer <session-token>`. The browser must treat the token as sensitive and must never log it or place it in a URL.

## Private environment configuration
Set `EITAA_APP_TOKEN` and `DATABASE_URL` as private environment variables in the hosting service. Do not put real values in this repository, GitHub Pages, frontend JavaScript, or screenshots. The checked-in `.env.example` contains placeholders only.

`DATABASE_SSL=require` is the default and verifies the database TLS certificate. Set `DATABASE_SSL=disable` only for a trusted local development database. The pool is limited to 10 connections, with bounded idle and connection timeouts.

The verifier follows the HMAC-SHA256 process shown in Eitaa's published initData validation example. It rejects duplicate parameters, invalid signatures, malformed user data, and launch data older than one hour. The one-hour age limit is a conservative application policy, not a claim that Eitaa itself guarantees that exact lifetime.

## Important security boundaries
- The auth endpoint verifies launch data before creating a session. It refuses to issue a session when PostgreSQL is not configured.
- Session tokens are random opaque values. Only SHA-256 hashes are stored in `user_sessions`; tokens are returned only at login.
- Sessions expire after seven days and can be revoked by logout. The server checks expiry and revocation on every profile lookup.
- Do not trust user identifiers supplied separately by browser JavaScript.
- Never log or expose the full initData string or bearer session token.
- Invitation tokens are random 256-bit values; only their SHA-256 hashes are persisted. A replacement invitation invalidates prior unused invitations for the same account and group.
- Never put bot tokens, signing secrets, private keys, or database credentials in this public repository.
- Apply migrations `001_initial_schema.sql`, `002_user_sessions.sql`, and `003_membership_requests.sql` with `npm run migrate` after provisioning PostgreSQL.
- Group creation is wired to `POST /api/v1/groups`. The account identity is loaded from the verified server-side session; caller-supplied user IDs are not accepted. The database unique constraint remains the concurrency-safe enforcement of the one-group-per-account rule.
- Group creation HTTP tests currently verify the authentication boundary and database-unavailable behavior. Repository transaction tests use a mocked PostgreSQL client; a live PostgreSQL integration test is still pending.
- The PostgreSQL pool, migration runner, and session repository are implemented, but no live database has been provisioned or connected yet.
- Full member administration (removal, bans/unbans, deputy assignment), ownership transfer, public group discovery, Eitaa deep-link delivery for invitation tokens, and realtime audio are not implemented.
- Configure `ALLOWED_ORIGINS` to the exact production frontend origin when deploying.
