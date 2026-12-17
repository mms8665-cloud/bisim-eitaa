# Database design

The first schema migration is `migrations/001_initial_schema.sql` and targets PostgreSQL. The second migration, `migrations/002_user_sessions.sql`, adds persistent login sessions and must be applied after the initial schema.

## Scope

The initial migration defines:
- `users`: Eitaa account identifiers stored as text to avoid numeric precision/overflow issues.
- `groups`: group identity, creator, current owner, category, visibility, capacity and lifecycle state.
- `group_memberships`: each user's role and membership state in a group.
- `group_invites`: single-account invitations; only a SHA-256 token hash is stored.
- `group_audit_log`: an append-oriented record of administrative events.

The session migration defines `user_sessions`. It stores a SHA-256 hash of each opaque bearer token, the associated Eitaa account, creation/expiry timestamps, and an optional revocation timestamp. Raw bearer tokens are never stored.

The unique constraint on `groups.created_by` preserves the initial rule that one Eitaa account may create only one group, including after that group is soft-deleted. A deleted group can later be purged according to a retention policy, but its creator record must be retained if this one-group-ever rule is still required.

## Migration runner

Run `npm run migrate` after setting `DATABASE_URL` in the private environment. The runner:
- acquires a PostgreSQL advisory lock to prevent concurrent migration runs;
- creates `schema_migrations` if needed;
- applies numbered SQL files in lexical order;
- records each successful migration in the same transaction as its schema changes;
- skips migrations already recorded;
- rolls back a failed migration and releases the lock.

Do not run migrations against a production database until its backup/restore procedure is understood. The migration runner has unit tests with a mocked client; it has not yet been tested against a provisioned live PostgreSQL server.

## Connection and session layer

`database.js` creates a bounded `pg` Pool only when `DATABASE_URL` is present. It defaults to TLS with certificate verification enabled, supports explicitly disabling TLS for trusted local development, and applies connection/idle timeouts. The `/health/ready` endpoint performs a minimal `SELECT 1`; `/health` remains a process-only liveness check.

After successful Eitaa initData verification, `sessions-repository.js` upserts the verified user and inserts a seven-day session inside one transaction. The API returns the opaque token once. The `/api/v1/me` endpoint hashes the presented bearer token and looks up only non-revoked, unexpired sessions. Logout revokes the matching session.

No production database URL or credentials belong in Git. Configure `DATABASE_URL` and, if needed, `DATABASE_SSL` in the hosting provider's private environment settings.

## Rules that the service must enforce transactionally

A relational CHECK constraint cannot safely count rows in another table. Before implementing the remaining membership, role, and invitation APIs, enforce these checks inside database transactions (and consider row-level locking):
1. At most 20 active memberships in the free version. The schema permits a capacity up to 50 for a future paid tier; the service must authorize any increase.
2. At most four active deputies per group.
3. Exactly one active owner membership, matching `groups.owner_id`.
4. The group creator must remain recorded separately from the current owner so ownership transfer does not free the creator's one-group allowance.
5. Invite acceptance must atomically verify the authenticated Eitaa account matches `invited_eitaa_user_id`, the invite is unexpired and unused, then set `used_at` and create membership in the same transaction.
6. A banned account must not be re-added through an invite or approval flow.

Never accept an Eitaa user ID from an untrusted client as proof of identity. Resolve it from a verified server-side session. Never store raw invitation tokens or Eitaa launch data in logs.

## Migration status

Neither migration has been run against a live PostgreSQL instance, and no database has been provisioned yet. The group-creation HTTP route is implemented but cannot complete successfully until a PostgreSQL database is configured and migrations are applied. The session and migration runner have mocked-client unit tests; these are not live PostgreSQL integration tests.

`groups-repository.js` implements atomic group creation plus the initial owner membership, and its unit tests also use a mocked client. The `POST /api/v1/groups` endpoint is now wired to the verified server-side session layer. It accepts only `name`, `category`, and `visibility`; resolves the creator from the bearer session; and writes the group plus its owner membership in one transaction. The unique constraint on `groups.created_by` enforces the one-group-per-account rule under concurrent requests. HTTP tests currently cover missing authentication, rejection of caller-supplied identity, and the database-unavailable response. Repository transaction tests use a mocked PostgreSQL client; no live PostgreSQL integration test has been run.
