# Database design

The PostgreSQL schema is created by sixteen ordered migrations:

1. `migrations/001_initial_schema.sql`: users, groups, memberships, invitations and audit log.
2. `migrations/002_user_sessions.sql`: persistent login sessions.
3. `migrations/003_membership_requests.sql`: approval-based membership requests.
4. `migrations/004_one_non_deleted_group_per_owner.sql`: one non-deleted group per current owner.
5. `migrations/005_account_deletion.sql`: nullable historical creator/decision references and `ON DELETE SET NULL` relationships required for account deletion.
6. `migrations/006_invites_without_placeholder_users.sql`: removes the invitee foreign key so issuing an invitation does not create a placeholder user account.
7. `migrations/007_group_audio_floor_leases.sql`: one current push-to-talk floor lease per group, bound to an existing membership.
8. `migrations/008_durable_audio_revocation_outbox.sql`: durable revocation jobs that survive group and membership deletion.
9. `migrations/009_per_turn_livekit_rooms.sql`: durable per-turn room identities, exact room names on leases/outbox jobs, legacy room-name backfill, and permanent room-name tombstones.
10. `migrations/010_close_turn_on_floor_delete.sql`: terminalizes linked turns on every floor deletion, including membership/group cascades, after the revocation outbox has captured the old room identity.
11. `migrations/011_idempotent_group_audio_turn_requests.sql`: persists account- and group-bound request keys so a retry returns the original turn instead of creating another.
12. `migrations/012_per_turn_participant_registry.sql`: stores opaque per-turn identities for speakers and listeners and expands the revocation outbox to one independently claimable job per participant.
13. `migrations/013_group_audio_fifo_queue.sql`: adds durable per-group FIFO push-to-talk requests, one active request per member, and one current offer per group.
14. `migrations/014_atomic_audio_queue_turn_handoff.sql`: binds an offered queue request to its turn, keeps consumed requests active until turn completion, and marks queue requests complete when turns end or fail.
15. `migrations/015_free_group_capacity_exactly_20.sql`: enforces the free group capacity as exactly 20 members at the database layer.
16. `migrations/016_welcome_message_delivery.sql`: tracks eligibility and one-time delivery state for first-login welcome messages; ambiguous delivery is not automatically retried.

## Scope

The initial migration defines:
- `users`: Eitaa account identifiers stored as text to avoid numeric precision/overflow issues.
- `groups`: group identity, creator, current owner, category, visibility, capacity and lifecycle state.
- `group_memberships`: each user's role and membership state in a group.
- `group_invites`: single-account invitations; only a SHA-256 token hash is stored. The invitee's Eitaa ID is retained as the invitation target without creating a user row or requiring that the account has previously signed in.
- `group_audit_log`: an append-oriented record of administrative events.

The session migration defines `user_sessions`. It stores a SHA-256 hash of each opaque bearer token, the associated Eitaa account, creation/expiry timestamps, and an optional revocation timestamp. Raw bearer tokens are never stored.

The membership-request migration defines `group_membership_requests`, including pending/approved/rejected states and a partial unique index preventing duplicate pending requests for the same account and group.

Migration 004 removes the original uniqueness constraint on `groups.created_by` and creates a partial unique index on `groups.owner_id` for rows whose status is not `deleted`. This implements the current policy: each account can own at most one non-deleted group. A suspended group still occupies the owner's allowance; a deleted group does not. A successful ownership transfer releases the former owner's allowance and assigns the allowance to the new owner. The `created_by` value remains as historical creator information and is not the current ownership limit.

**Existing-database caution:** if a database already contains multiple non-deleted groups with the same `owner_id`, migration 004 will fail when it attempts to create the unique index. Inspect and resolve those records deliberately before applying the migration; the migration does not delete or merge groups automatically.

## Migration runner

Run `npm run migrate` after setting `DATABASE_URL` in the private environment. The runner:
- acquires a PostgreSQL advisory lock to prevent concurrent migration runs;
- creates `schema_migrations` if needed;
- applies numbered SQL files in lexical order;
- records each successful migration in the same transaction as its schema changes;
- skips migrations already recorded;
- rolls back a failed migration and releases the lock.

The migration runner has unit tests and is also invoked by PostgreSQL integration tests in CI. CI uses a temporary PostgreSQL service, not a production database. No live production database has been provisioned.


## Realtime audio schema groundwork

Migration 009 adds `group_audio_turns` with a unique, immutable `room_name` per turn and a partial unique index allowing at most one non-terminal turn per group. Database triggers prevent changing the turn's room/binding identity, deleting its tombstone, or reopening a terminal turn; a state-transition guard permits only creating→active/failed, active→ending/failed, and ending→ended/failed. A composite foreign key binds a floor's turn ID, group, lease ID, room name, and opaque participant identity to the same turn row. Permanent turn rows do not store raw Eitaa account IDs. Turn rows deliberately have no cascading group foreign key and cannot be deleted; they act as permanent room-name tombstones so a historical room name cannot be reused.

The floor lease and revocation outbox now carry the exact `livekit_room_name` and optional `turn_id`. The outbox remains independent of group, membership, and turn foreign keys so it can survive lifecycle deletion. Existing floor/outbox rows are backfilled to the legacy room name `group_id::text`, matching the old worker behavior. The floor-delete trigger copies the exact room name and turn ID into the outbox in the same transaction.

The revocation worker now passes the stored `livekit_room_name` to its adapter instead of deriving the room from `group_id`. `group-audio-turn-repository.js` now creates a unique turn row and matching floor lease in one transaction, can activate a creating turn only while the same active member still holds the unexpired lease, and ends/fails turns using lease-bound transitions. `group-audio-turn-postgres.integration.test.js` exercises concurrent claims, exact floor/turn binding, activation, end-triggered outbox persistence, and blocking the next turn until revocation completion. Migration 010 closes turns on any floor deletion, including database cascades, after the earlier BEFORE DELETE trigger has enqueued the exact revocation target. The per-turn repository now requires a client-generated UUID idempotency key. A transaction-scoped advisory lock serializes reuse of the same key; the request row is stored atomically with the turn and floor. A retry by the same active member in the same group returns the original turn (including its current state), while a key reused by another account or group is rejected. Request records cascade with group/account deletion but reference permanent turn tombstones. This repository is still not wired to HTTP routes, room provisioning, token issuance, or a running worker; no audio API or LiveKit worker service is running. Do not enable audio until real LiveKit old-token isolation tests are complete.

## Connection and session layer

`database.js` creates a bounded `pg` Pool only when `DATABASE_URL` is present. It defaults to TLS with certificate verification enabled, supports explicitly disabling TLS for trusted local development, and applies connection/idle timeouts. The `/health/ready` endpoint performs a minimal `SELECT 1`; `/health` remains a process-only liveness check.

After successful Eitaa initData verification, `sessions-repository.js` upserts the verified user and inserts a seven-day session inside one transaction. The API returns the opaque token once. The `/api/v1/me` endpoint hashes the presented bearer token and looks up only non-revoked, unexpired sessions. Logout revokes the matching session.

No production database URL or credentials belong in Git. Configure `DATABASE_URL` and, if needed, `DATABASE_SSL` in the hosting provider's private environment settings.

## Transactional rules

The service enforces membership, role, and invitation rules inside database transactions, using group-row locks where serialization is required:
1. Active membership capacity is checked transactionally; the service must authorize any future paid-tier increase.
2. Deputy count and role transitions are checked by member-management operations.
3. Ownership transfer updates the group owner and membership roles together; the database index enforces the one-non-deleted-group-per-owner rule.
4. `created_by` remains as historical creator information; the current allowance is based on `owner_id` and group status, not the original creator.
5. Invite acceptance atomically verifies the authenticated Eitaa account matches `invited_eitaa_user_id`, the invite is unexpired and unused, then marks it used and creates membership.
6. A banned account cannot be re-added through invite or approval flows.
7. Pending membership requests are protected by a partial unique index; approval checks capacity and updates membership and request state transactionally.
8. Account deletion locks the account row and removes owned groups, account memberships/invitations/requests, and the account in one transaction. Historical audit rows in surviving groups are retained with the deleted account references anonymized.

Never accept an Eitaa user ID from an untrusted client as proof of identity. Resolve it from a verified server-side session. Never store raw invitation tokens or Eitaa launch data in logs.

## Verification status

GitHub Actions runs syntax checks and the backend test suite on Node.js 24 and 26. The PostgreSQL-backed CI job applies the real migrations and runs integration tests against a temporary PostgreSQL service.

The PostgreSQL integration coverage includes:
- persistent sessions, token hashing, expiry and revocation;
- account-bound, hashed, single-use invitations;
- membership, owner/deputy permissions, bans and ownership transfer;
- membership request and group administration flows;
- account deletion, owned-group cascade, surviving-group reference anonymization, and HTTP confirmation/session invalidation;
- expired-session and invitation retention cleanup, while checking that audit events are retained.

These are CI integration tests against temporary infrastructure. They do not prove production deployment readiness, provider networking, backup/restore, or operational monitoring.

No production PostgreSQL instance is provisioned by this repository or by the CI workflow. Group creation and other database-backed HTTP operations cannot be used in a public deployment until a PostgreSQL database is configured and migrations are applied.


## Per-turn participant identities and revocation

Migration 012 adds `group_audio_turn_participants`. Each active turn participant has a backend-generated opaque `participant_identity`, a permanent turn/room/lease binding, a role (`speaker` or `listener`), and a database mapping to the authenticated Eitaa membership. The Eitaa account identifier is used only by the backend/database; it is never used as the LiveKit identity. The speaker row is inserted in the same transaction that creates the turn and floor. Listener registration rechecks the active group, active membership, exact active turn and unexpired floor, and is idempotent for the same member in the same turn.

The revocation outbox now has a distinct `revocation_id` primary key and permits multiple participant jobs for one floor lease. The unique pair `(lease_id, participant_identity)` prevents duplicate jobs for the same participant while allowing every listener and speaker to be revoked independently. Turn closure changes all active participant rows to `revoking`, which durably enqueues each one. Membership status loss and membership deletion also enqueue that member's participant job. Successful worker confirmation marks the matching participant row `revoked`; the outbox itself remains independent of group/member foreign keys and survives their deletion.

The worker now claims/completes/retries by `revocation_id`, not by floor lease ID, and uses that job ID as its idempotency key. A floor lease can therefore produce multiple independently retried remote revocations without one participant's completion hiding another participant's pending work. This is still database groundwork: no HTTP join route, LiveKit token issuance, or running worker service exists. Audio remains disabled until real-server token isolation and Eitaa WebView tests pass.
