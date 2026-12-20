# Database design

The first schema migration is `migrations/001_initial_schema.sql` and targets PostgreSQL. The second migration, `migrations/002_user_sessions.sql`, adds persistent login sessions. The third migration, `migrations/003_membership_requests.sql`, adds approval-based membership requests.

## Scope

The initial migration defines:
- `users`: Eitaa account identifiers stored as text to avoid numeric precision/overflow issues.
- `groups`: group identity, creator, current owner, category, visibility, capacity and lifecycle state.
- `group_memberships`: each user's role and membership state in a group.
- `group_invites`: single-account invitations; only a SHA-256 token hash is stored.
- `group_audit_log`: an append-oriented record of administrative events.

The session migration defines `user_sessions`. It stores a SHA-256 hash of each opaque bearer token, the associated Eitaa account, creation/expiry timestamps, and an optional revocation timestamp. Raw bearer tokens are never stored.

The membership-request migration defines `group_membership_requests`, including pending/approved/rejected states and a partial unique index preventing duplicate pending requests for the same account and group.

The unique constraint on `groups.created_by` preserves the initial rule that one Eitaa account may create only one group, including after that group is soft-deleted. A deleted group can later be purged according to a retention policy, but its creator record must be retained if this one-group-ever rule is still required.

## Migration runner

Run `npm run migrate` after setting `DATABASE_URL` in the private environment. The runner:
- acquires a PostgreSQL advisory lock to prevent concurrent migration runs;
- creates `schema_migrations` if needed;
- applies numbered SQL files in lexical order;
- records each successful migration in the same transaction as its schema changes;
- skips migrations already recorded;
- rolls back a failed migration and releases the lock.

The migration runner has unit tests and is also invoked by PostgreSQL integration tests in CI. CI uses a temporary PostgreSQL service, not a production database. No live production database has been provisioned.

## Connection and session layer

`database.js` creates a bounded `pg` Pool only when `DATABASE_URL` is present. It defaults to TLS with certificate verification enabled, supports explicitly disabling TLS for trusted local development, and applies connection/idle timeouts. The `/health/ready` endpoint performs a minimal `SELECT 1`; `/health` remains a process-only liveness check.

After successful Eitaa initData verification, `sessions-repository.js` upserts the verified user and inserts a seven-day session inside one transaction. The API returns the opaque token once. The `/api/v1/me` endpoint hashes the presented bearer token and looks up only non-revoked, unexpired sessions. Logout revokes the matching session.

No production database URL or credentials belong in Git. Configure `DATABASE_URL` and, if needed, `DATABASE_SSL` in the hosting provider's private environment settings.

## Transactional rules

The service enforces membership, role, and invitation rules inside database transactions, using group-row locks where serialization is required:
1. Active membership capacity is checked transactionally; the service must authorize any future paid-tier increase.
2. Deputy count and role transitions are checked by member-management operations.
3. Ownership transfer updates the group owner and membership roles together.
4. The group creator remains recorded separately from the current owner so ownership transfer does not free the creator's one-group allowance.
5. Invite acceptance atomically verifies the authenticated Eitaa account matches `invited_eitaa_user_id`, the invite is unexpired and unused, then marks it used and creates membership.
6. A banned account cannot be re-added through invite or approval flows.
7. Pending membership requests are protected by a partial unique index; approval checks capacity and updates membership and request state transactionally.

Never accept an Eitaa user ID from an untrusted client as proof of identity. Resolve it from a verified server-side session. Never store raw invitation tokens or Eitaa launch data in logs.

## Verification status

GitHub Actions runs syntax checks and the backend test suite on Node.js 20 and 22. The PostgreSQL-backed CI job applies the real migrations and runs integration tests against a temporary PostgreSQL service.

The PostgreSQL integration coverage includes:
- persistent sessions, token hashing, expiry and revocation;
- account-bound, hashed, single-use invitations;
- membership, owner/deputy permissions, bans and ownership transfer;
- membership request and group administration flows;
- expired-session and invitation retention cleanup, while checking that audit events are retained.

These are CI integration tests against temporary infrastructure. They do not prove production deployment readiness, provider networking, backup/restore, or operational monitoring.

No production PostgreSQL instance is provisioned by this repository or by the CI workflow. Group creation and other database-backed HTTP operations cannot be used in a public deployment until a PostgreSQL database is configured and migrations are applied.