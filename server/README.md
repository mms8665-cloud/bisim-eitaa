# Bisim Eitaa API

Node.js HTTP API for Eitaa Mini App authentication, persistent sessions, groups, invitations, membership requests, and group-member administration.

## Requirements

- Node.js 24 or newer
- PostgreSQL 14 or newer for database-backed features

## Run locally

```sh
npm ci
npm run check
npm test
npm run migrate
npm start
```

Set a private `DATABASE_URL` before running migrations. Migrations run in filename order, are recorded in `schema_migrations`, use a PostgreSQL advisory lock, and execute each migration in its own transaction.

## HTTP endpoints

All authenticated endpoints require `Authorization: Bearer <session-token>`.

### Health and authentication

- `GET /health`: process liveness only; it does not prove database readiness.
- `GET /health/ready`: checks PostgreSQL with `SELECT 1`; returns 503 when unavailable.
- `GET /api/v1/status`: reports configured service capabilities without exposing secrets.
- `POST /api/v1/auth/eitaa`: validates signed Eitaa `initData`, creates a seven-day session, and returns its bearer token once.
- `GET /api/v1/me`: returns the identity for a valid session.
- `POST /api/v1/auth/logout`: revokes the presented session.
- `POST /api/v1/me/delete`: permanently deletes the authenticated account and its owned groups. Requires the exact JSON body `{ "confirm": true }`; the account identity is always taken from the verified bearer session. This operation is irreversible.

### Groups and membership

- `GET /api/v1/groups/discover?q=<text>&offset=<number>`: lists active public groups in pages of 20; optional name search is limited to 60 characters and `offset` defaults to 0 and is bounded to 100,000. Private and approval-only groups are excluded, and member identities are never returned.
- `GET /api/v1/groups/mine`: returns the non-deleted group currently owned by the authenticated account, or `null`. This follows current ownership after a transfer, not original creation.
- `POST /api/v1/groups`: creates one free group for the authenticated Eitaa account. The server assigns a fixed capacity of 20 active members; client-supplied capacity or plan fields are ignored. Accepts only `name`, `category`, and `visibility`; the owner membership and group record are committed in one transaction.

All groups currently created by the API are free groups with a 20-member limit. A 50-member limit is reserved for a future verified three-month paid subscription; paid-plan activation and billing are not implemented, so no client can request or unlock that capacity.
- `GET /api/v1/groups/:groupId/members`: returns the active roster to an authenticated active member.
- `POST /api/v1/groups/:groupId/requests`: creates a membership request for approval/public groups. Private groups remain invite-only.
- `GET /api/v1/groups/:groupId/requests?offset=<number>`: lists pending requests for active owners and deputies in pages of 50; `offset` defaults to 0 and is bounded to 100,000.
- `POST /api/v1/groups/:groupId/requests/:requestId/decision`: approves or rejects a pending request. Approval enforces the 20-member capacity and adds the applicant as a normal member.
- `POST /api/v1/groups/:groupId/leave`: lets a non-owner leave. The owner must transfer ownership first.
- `POST /api/v1/groups/:groupId/members/:targetEitaaUserId/action`: performs one of `remove`, `ban`, `unban`, `promote_deputy`, `demote_deputy`, or `transfer_owner`, subject to role and target-state rules.
- `GET /api/v1/groups/:groupId/removed-members?offset=<number>`: lists removed accounts to active owners and deputies in pages of 50; `offset` defaults to 0 and is bounded to 100,000.
- `GET /api/v1/groups/:groupId/banned-members?offset=<number>`: lists banned accounts to the active group owner only in pages of 50; `offset` defaults to 0 and is bounded to 100,000.

Group discovery, member-list endpoints, and the pending-request endpoint return `nextOffset` when another page is available, otherwise `null`. The UI loads later pages only when requested.

### Invitations

- `POST /api/v1/groups/:groupId/invites`: issues a seven-day, single-use invitation for one specified Eitaa account. Only active owners and deputies can issue invitations.
- `POST /api/v1/invites/accept`: accepts an invitation for the authenticated Eitaa account only. Wrong-account, expired, used, banned, and full-group cases are rejected.

Invitation tokens are random 256-bit values. The raw token is returned once for copying; only its SHA-256 hash is stored. Creating a replacement invitation invalidates prior unused invitations for the same account and group. After Eitaa signs the launch data, the API forwards a valid signed `start_param` to the client and the UI fills the invitation field without auto-accepting it. This is only the receiving side: the repository does not yet generate an Eitaa launch/deep link, because its exact supported URL format has not been verified.

### Free-group expiry and notifications

Each free group expires 45 days after creation. The current free-only release does not support upgrading groups. The server creates one in-app reminder per day on days 42, 43, and 44 for the current owner. At expiry, the group and ordinary group data are deleted automatically. Eitaa write permission is not required; notices are delivered through the authenticated in-app notification center.

- `GET /api/v1/me/notifications`: lists up to 50 notifications for the authenticated account.
- `POST /api/v1/me/notifications/:notificationId/read`: marks one of that account's notifications as read. A notification belonging to another account cannot be changed.

Apply migrations with `npm run migrate`, then keep `npm run group-expiry-worker` running under a process supervisor. The worker polls every minute. In Compose, start the `group-expiry-worker` service alongside the API. If it is stopped, reminders and deletion are delayed until it restarts.

When a group expires, group-linked reminders and group audit details are removed. A generic expiry notice remains in the owner's account without the deleted group ID or name. Only immutable audio-turn identity tombstones and pending LiveKit revocation jobs remain for security cleanup.

### Retention cleanup command

Run `npm run maintenance` as a one-off scheduled task using the same private database environment as the API. It removes expired/revoked sessions and consumed/expired invitations after the retention window (30 days by default). Set `RETENTION_DAYS` to an integer from 1 through 3650 to override the window. Audit log rows are not deleted. The command exits non-zero if the database is unavailable or cleanup fails; it does not start a background timer inside the API.

## Private environment configuration

Set `EITAA_APP_TOKEN` and `DATABASE_URL` as private environment variables in the hosting service. Never put real values in this repository, GitHub Pages, frontend JavaScript, or screenshots. The checked-in `.env.example` contains placeholders only.

`DATABASE_SSL=require` is the default and verifies the database TLS certificate. Set `DATABASE_SSL=disable` only for a trusted local development database. The connection pool is limited to 10 connections and uses bounded idle and connection timeouts.

The Eitaa verifier uses the documented HMAC-SHA256 validation procedure. It rejects duplicate parameters, invalid signatures, malformed user data, and launch data older than one hour. The one-hour age limit is an application policy, not a claim that Eitaa guarantees that exact lifetime.

## Security boundaries

- A session is issued only after launch-data verification and only when PostgreSQL is configured.
- Session tokens are random opaque values; only SHA-256 hashes are persisted. Tokens are returned only at login.
- Sessions expire after seven days and can be revoked. The server checks expiry and revocation on profile lookup.
- Never trust user identifiers supplied separately by browser JavaScript.
- Never log or expose the full `initData` string or bearer session token.
- The browser keeps the bearer token in memory only; it must not place it in URLs, browser storage, page markup, or logs.
- The API enforces the one-group-per-account rule with a database uniqueness constraint.
- Account deletion runs in one PostgreSQL transaction, removes owned groups and account-linked records, anonymizes retained historical references, and invalidates sessions through the user foreign key cascade.
- Membership-changing operations use a group row lock to serialize capacity, role, and deputy-limit decisions.
- Configure `ALLOWED_ORIGINS` to the exact production frontend origin.

## Verification and remaining work

GitHub Actions runs syntax checks and the backend test suite on Node.js 24 and 26. Its PostgreSQL service container applies the real migrations and runs the PostgreSQL integration test; this is temporary CI infrastructure, not a production database.

Implemented backend areas include Eitaa launch-data validation, persistent sessions, group creation, member roster, invitations, join requests, member removal/ban controls, deputy assignment, ownership transfer, leaving, removed/banned member lists, paginated pending membership requests, and audit events.

Not yet implemented: generation and delivery of Eitaa deep links for invitation tokens, and realtime push-to-talk audio. Signed `start_param` reception and manual token entry are implemented, but no unverified Eitaa URL format is constructed.

No production PostgreSQL instance is provisioned by this repository or by the CI workflow. Provisioning a hosted database is a separate deployment decision with separate billing.
