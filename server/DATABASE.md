# Database design

The first schema migration is `migrations/001_initial_schema.sql` and targets PostgreSQL.

## Scope

The migration defines:
- `users`: Eitaa account identifiers stored as text to avoid numeric precision/overflow issues.
- `groups`: group identity, creator, current owner, category, visibility, capacity and lifecycle state.
- `group_memberships`: each user's role and membership state in a group.
- `group_invites`: single-account invitations; only a SHA-256 token hash is stored.
- `group_audit_log`: an append-oriented record of administrative events.

The unique constraint on `groups.created_by` preserves the initial rule that one Eitaa account may create only one group, including after that group is soft-deleted. A deleted group can later be purged according to a retention policy, but its creator record must be retained if this one-group-ever rule is still required.

## Connection layer

`database.js` creates a bounded `pg` Pool only when `DATABASE_URL` is present. It defaults to TLS with certificate verification enabled, supports explicitly disabling TLS for trusted local development, and applies connection/idle timeouts. The `/health/ready` endpoint performs a minimal `SELECT 1`; `/health` remains a process-only liveness check.

No production database URL or credentials belong in Git. Configure `DATABASE_URL` and, if needed, `DATABASE_SSL` in the hosting provider's private environment settings.

## Rules that the service must enforce transactionally

A relational CHECK constraint cannot safely count rows in another table. Before enabling group APIs, implement these checks inside database transactions (and consider row-level locking):
1. At most 20 active memberships in the free version. The schema permits a capacity up to 50 for a future paid tier; the service must authorize any increase.
2. At most four active deputies per group.
3. Exactly one active owner membership, matching `groups.owner_id`.
4. The group creator must remain recorded separately from the current owner so ownership transfer does not free the creator's one-group allowance.
5. Invite acceptance must atomically verify the authenticated Eitaa account matches `invited_eitaa_user_id`, the invite is unexpired and unused, then set `used_at` and create membership in the same transaction.
6. A banned account must not be re-added through an invite or approval flow.

Never accept an Eitaa user ID from an untrusted client as proof of identity. Resolve it from a verified server-side session. Never store raw invitation tokens or Eitaa launch data in logs.

## Migration status

The schema has **not** been run against a live PostgreSQL instance, and no database has been provisioned yet. `groups-repository.js` implements atomic group creation plus the initial owner membership, and its unit tests use a mocked client; these are not live PostgreSQL integration tests.

The application does not use these tables until a migration runner, verified-session integration, and HTTP/service authorization layer are configured. The pool connection layer alone does not mean the database is provisioned or the schema has been applied.
