import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { createDatabasePool } from "./database.js";
import { runMigrations } from "./migrations-runner.js";
import { claimGroupAudioFloor, releaseGroupAudioFloor, GroupAudioFloorError } from "./group-audio-floor-repository.js";
import { claimAudioRevocationJobs, completeAudioRevocationJob, retryAudioRevocationJob } from "./group-audio-revocation-worker.js";

const enabled = Boolean(process.env.DATABASE_URL);
function newUserId() { return String(crypto.randomBytes(6).readUIntBE(0, 6) + 1); }

test("PostgreSQL revocation outbox survives floor, membership, group and suspension lifecycle changes", { skip: !enabled }, async () => {
  const pool = await createDatabasePool({ databaseUrl: process.env.DATABASE_URL, sslMode: "disable" });
  const groupId = crypto.randomUUID();
  const ownerId = newUserId(), memberId = newUserId(), otherId = newUserId();
  const createdLeaseIds = [];
  async function bindTurn(floor, participantIdentity) {
    const turnId = crypto.randomUUID();
    const roomName = `bisim-turn-${crypto.randomUUID()}`;
    await pool.query(
      `INSERT INTO group_audio_turns
        (turn_id, group_id, lease_id, room_name, participant_identity, state, activated_at)
       VALUES ($1, $2, $3, $4, $5, 'active', NOW())`,
      [turnId, groupId, floor.leaseId, roomName, participantIdentity]
    );
    await pool.query(
      `UPDATE group_audio_floors
       SET livekit_participant_identity = $2, livekit_room_name = $3, turn_id = $4
       WHERE group_id = $1`,
      [groupId, participantIdentity, roomName, turnId]
    );
    return { turnId, roomName };
  }
  async function endTurn(turnId) {
    await pool.query("UPDATE group_audio_turns SET state = 'ending', updated_at = NOW() WHERE turn_id = $1", [turnId]);
    await pool.query("UPDATE group_audio_turns SET state = 'ended', ended_at = NOW(), updated_at = NOW() WHERE turn_id = $1", [turnId]);
  }
  try {
    await runMigrations(pool);
    await pool.query(
      "INSERT INTO users (eitaa_user_id, first_name) VALUES ($1, 'Owner'), ($2, 'Member'), ($3, 'Other')",
      [ownerId, memberId, otherId]
    );
    await pool.query(
      `INSERT INTO groups (id, name, category, visibility, created_by, owner_id, max_members, status)
       VALUES ($1, 'Revocation outbox test', 'factory', 'private', $2, $2, 20, 'active')`,
      [groupId, ownerId]
    );
    await pool.query(
      `INSERT INTO group_memberships (group_id, eitaa_user_id, role, status)
       VALUES ($1, $2, 'owner', 'active'), ($1, $3, 'member', 'active'), ($1, $4, 'member', 'active')`,
      [groupId, ownerId, memberId, otherId]
    );

    const first = await claimGroupAudioFloor(pool, { groupId, authenticatedUser: { id: memberId } });
    createdLeaseIds.push(first.leaseId);
    const firstTurn = await bindTurn(first, "opaque-participant-release");
    await assert.rejects(
      pool.query(
        `INSERT INTO group_audio_turns (turn_id, group_id, lease_id, room_name, participant_identity, state, activated_at)
         VALUES ($1, $2, $3, $4, $5, 'active', NOW())`,
        [crypto.randomUUID(), groupId, crypto.randomUUID(), `bisim-turn-${crypto.randomUUID()}`, `opaque-${crypto.randomUUID()}`]
      ),
      /group_audio_turns_one_open_per_group_idx/
    );

    assert.deepEqual(
      await releaseGroupAudioFloor(pool, { groupId, authenticatedUser: { id: memberId }, leaseId: first.leaseId }),
      { groupId, released: true }
    );
    let job = await pool.query(
      "SELECT group_id, participant_identity, livekit_room_name, turn_id, state FROM group_audio_revocation_outbox WHERE lease_id = $1",
      [first.leaseId]
    );
    assert.equal(job.rowCount, 1);
    assert.equal(job.rows[0].participant_identity, "opaque-participant-release");
    assert.equal(job.rows[0].livekit_room_name, firstTurn.roomName);
    assert.equal(job.rows[0].turn_id, firstTurn.turnId);
    assert.equal(job.rows[0].state, "pending");
    await assert.rejects(
      pool.query("UPDATE group_audio_turns SET room_name = $2 WHERE turn_id = $1", [firstTurn.turnId, `bisim-turn-${crypto.randomUUID()}`]),
      /audio_turn_room_name_is_immutable/
    );
    await assert.rejects(
      pool.query("DELETE FROM group_audio_turns WHERE turn_id = $1", [firstTurn.turnId]),
      /audio_turn_identity_is_permanent/
    );
    await assert.rejects(
      claimGroupAudioFloor(pool, { groupId, authenticatedUser: { id: otherId } }),
      error => error instanceof GroupAudioFloorError && error.code === "floor_revocation_pending"
    );
    const firstTurnState = await pool.query("SELECT state FROM group_audio_turns WHERE turn_id = $1", [firstTurn.turnId]);
    assert.equal(firstTurnState.rows[0].state, "ended", "floor release must terminalize the linked turn");
    await assert.rejects(
      pool.query("UPDATE group_audio_turns SET state = 'active' WHERE turn_id = $1", [firstTurn.turnId]),
      /audio_turn_state_is_terminal/
    );
    await pool.query(
      "UPDATE group_audio_revocation_outbox SET state = 'completed', completed_at = NOW(), updated_at = NOW() WHERE lease_id = $1",
      [first.leaseId]
    );
    const second = await claimGroupAudioFloor(pool, { groupId, authenticatedUser: { id: otherId } });
    createdLeaseIds.push(second.leaseId);
    const secondTurn = await bindTurn(second, "opaque-participant-membership");
    await pool.query("DELETE FROM group_memberships WHERE group_id = $1 AND eitaa_user_id = $2", [groupId, otherId]);
    job = await pool.query(
      "SELECT participant_identity, livekit_room_name, turn_id, state FROM group_audio_revocation_outbox WHERE lease_id = $1",
      [second.leaseId]
    );
    assert.equal(job.rowCount, 1, "membership cascade must enqueue revocation");
    assert.equal(job.rows[0].participant_identity, "opaque-participant-membership");
    assert.equal(job.rows[0].livekit_room_name, secondTurn.roomName);
    assert.equal(job.rows[0].turn_id, secondTurn.turnId);
    assert.equal(job.rows[0].state, "pending");

    const secondTurnState = await pool.query("SELECT state FROM group_audio_turns WHERE turn_id = $1", [secondTurn.turnId]);
    assert.equal(secondTurnState.rows[0].state, "ended", "membership cascade must terminalize the linked turn");
    await pool.query(
      "UPDATE group_audio_revocation_outbox SET state = 'completed', completed_at = NOW(), updated_at = NOW() WHERE lease_id = $1",
      [second.leaseId]
    );
    const third = await claimGroupAudioFloor(pool, { groupId, authenticatedUser: { id: memberId } });
    createdLeaseIds.push(third.leaseId);
    const thirdTurn = await bindTurn(third, "opaque-participant-suspension");
    await pool.query("UPDATE groups SET status = 'suspended', updated_at = NOW() WHERE id = $1", [groupId]);
    job = await pool.query(
      "SELECT participant_identity, livekit_room_name, turn_id, state FROM group_audio_revocation_outbox WHERE lease_id = $1",
      [third.leaseId]
    );
    assert.equal(job.rowCount, 1, "group suspension must enqueue revocation");
    assert.equal(job.rows[0].participant_identity, "opaque-participant-suspension");
    assert.equal(job.rows[0].livekit_room_name, thirdTurn.roomName);
    assert.equal(job.rows[0].turn_id, thirdTurn.turnId);
    assert.equal(job.rows[0].state, "pending");
    const thirdTurnState = await pool.query("SELECT state FROM group_audio_turns WHERE turn_id = $1", [thirdTurn.turnId]);
    assert.equal(thirdTurnState.rows[0].state, "ended", "group suspension must terminalize the linked turn");

    await pool.query("DELETE FROM groups WHERE id = $1", [groupId]);
    const persisted = await pool.query(
      "SELECT lease_id, group_id, state FROM group_audio_revocation_outbox WHERE lease_id = ANY($1::uuid[]) ORDER BY lease_id",
      [createdLeaseIds]
    );
    assert.equal(persisted.rowCount, 3, "outbox rows must survive group deletion");
  } finally {
    await pool.query("DELETE FROM group_audio_revocation_outbox WHERE group_id = $1", [groupId]).catch(() => {});
    await pool.query("DELETE FROM groups WHERE id = $1", [groupId]).catch(() => {});
    await pool.query("DELETE FROM users WHERE eitaa_user_id = ANY($1::text[])", [[ownerId, memberId, otherId]]).catch(() => {});
    await pool.end();
  }
});


test("PostgreSQL revocation worker claims jobs safely and retries unconfirmed revocations", { skip: !enabled }, async () => {
  const pool = await createDatabasePool({ databaseUrl: process.env.DATABASE_URL, sslMode: "disable" });
  const groupId = crypto.randomUUID();
  const leaseIds = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
  const identities = ["opaque-worker-one", "opaque-worker-two", "opaque-worker-three"];
  const roomNames = leaseIds.map(() => `bisim-turn-${crypto.randomUUID()}`);
  try {
    await runMigrations(pool);
    for (let i = 0; i < leaseIds.length; i += 1) {
      await pool.query(
        `INSERT INTO group_audio_revocation_outbox
          (lease_id, group_id, participant_identity, livekit_room_name, state, next_attempt_at)
         VALUES ($1, $2, $3, $4, 'pending', NOW())`,
        [leaseIds[i], groupId, identities[i], roomNames[i]]
      );
    }

    const [batchA, batchB] = await Promise.all([
      claimAudioRevocationJobs(pool, { batchSize: 1, groupId }),
      claimAudioRevocationJobs(pool, { batchSize: 1, groupId })
    ]);
    assert.equal(batchA.length, 1);
    assert.equal(batchB.length, 1);
    assert.notEqual(batchA[0].revocation_id, batchB[0].revocation_id, "concurrent workers must not claim the same row");
    assert.ok(batchA[0].claim_token);
    assert.ok(batchB[0].claim_token);

    const first = batchA[0];
    assert.equal(await completeAudioRevocationJob(pool, {
      revocationId: first.revocation_id, claimToken: first.claim_token
    }), true);
    assert.equal(await completeAudioRevocationJob(pool, {
      revocationId: first.revocation_id, claimToken: first.claim_token
    }), false, "a completed or stale claim token cannot complete twice");

    const second = batchB[0];
    assert.equal(await retryAudioRevocationJob(pool, {
      revocationId: second.revocation_id, claimToken: second.claim_token, errorCode: "remote_timeout"
    }), true);
    const retryRow = await pool.query(
      "SELECT state, attempts, last_error_code, claim_token, next_attempt_at > NOW() AS delayed FROM group_audio_revocation_outbox WHERE lease_id = $1",
      [second.lease_id]
    );
    assert.equal(retryRow.rows[0].state, "retry");
    assert.equal(retryRow.rows[0].attempts, 1);
    assert.equal(retryRow.rows[0].last_error_code, "remote_timeout");
    assert.equal(retryRow.rows[0].claim_token, null);
    assert.equal(retryRow.rows[0].delayed, true);
    // Keep the retry deliberately not due while testing the independent third job.
    // CI duration varies; the production backoff is intentionally time-based.
    await pool.query(
      "UPDATE group_audio_revocation_outbox SET next_attempt_at = NOW() + INTERVAL '1 hour' WHERE lease_id = $1",
      [second.lease_id]
    );

    const { processAudioRevocationBatch } = await import("./group-audio-revocation-worker.js");
    const processedJob = await pool.query("SELECT revocation_id FROM group_audio_revocation_outbox WHERE lease_id = $1", [leaseIds[2]]);
    const processed = await processAudioRevocationBatch(pool, async ({ roomName, participantIdentity, idempotencyKey }) => {
      assert.equal(roomName, roomNames[2]);
      assert.equal(participantIdentity, identities[2]);
      assert.equal(idempotencyKey, processedJob.rows[0].revocation_id);
      return { confirmed: true };
    }, { batchSize: 5, groupId });
    assert.deepEqual(processed, { claimed: 1, completed: 1, retried: 0, staleClaims: 0 });

    const completedRow = await pool.query(
      "SELECT state, completed_at, claimed_at, claim_token FROM group_audio_revocation_outbox WHERE lease_id = $1",
      [leaseIds[2]]
    );
    assert.equal(completedRow.rows[0].state, "completed");
    assert.ok(completedRow.rows[0].completed_at);
    assert.equal(completedRow.rows[0].claimed_at, null);
    assert.equal(completedRow.rows[0].claim_token, null);
  } finally {
    await pool.query("DELETE FROM group_audio_revocation_outbox WHERE group_id = $1", [groupId]).catch(() => {});
    await pool.end();
  }
});


test("PostgreSQL account deletion preserves LiveKit revocations for owned and joined groups", { skip: !enabled }, async () => {
  const pool = await createDatabasePool({ databaseUrl: process.env.DATABASE_URL, sslMode: "disable" });
  const accountId = newUserId();
  const otherOwnerId = newUserId();
  const ownedGroupId = crypto.randomUUID();
  const joinedGroupId = crypto.randomUUID();
  const leases = [];
  async function addActiveTurn(groupId, floor, label) {
    const turnId = crypto.randomUUID();
    const roomName = `bisim-turn-${crypto.randomUUID()}`;
    const participantIdentity = `bisim-${crypto.randomUUID()}`;
    await pool.query(
      `INSERT INTO group_audio_turns
        (turn_id, group_id, lease_id, room_name, participant_identity, state, activated_at)
       VALUES ($1, $2, $3, $4, $5, 'active', NOW())`,
      [turnId, groupId, floor.leaseId, roomName, participantIdentity]
    );
    await pool.query(
      `UPDATE group_audio_floors
       SET livekit_participant_identity = $2, livekit_room_name = $3, turn_id = $4
       WHERE group_id = $1`,
      [groupId, participantIdentity, roomName, turnId]
    );
    leases.push({ leaseId: floor.leaseId, groupId, roomName, participantIdentity, label });
  }

  try {
    await runMigrations(pool);
    await pool.query(
      "INSERT INTO users (eitaa_user_id, first_name) VALUES ($1, 'Deleting account'), ($2, 'Other owner')",
      [accountId, otherOwnerId]
    );
    await pool.query(
      `INSERT INTO groups (id, name, category, visibility, created_by, owner_id, max_members, status)
       VALUES ($1, 'Owned account-deletion group', 'factory', 'private', $2, $2, 20, 'active'),
              ($3, 'Joined account-deletion group', 'factory', 'private', $4, $4, 20, 'active')`,
      [ownedGroupId, accountId, joinedGroupId, otherOwnerId]
    );
    await pool.query(
      `INSERT INTO group_memberships (group_id, eitaa_user_id, role, status)
       VALUES ($1, $2, 'owner', 'active'),
              ($3, $4, 'owner', 'active'),
              ($3, $2, 'member', 'active')`,
      [ownedGroupId, accountId, joinedGroupId, otherOwnerId]
    );

    const ownedFloor = await claimGroupAudioFloor(pool, {
      groupId: ownedGroupId, authenticatedUser: { id: accountId }
    });
    await addActiveTurn(ownedGroupId, ownedFloor, "owned");
    const joinedFloor = await claimGroupAudioFloor(pool, {
      groupId: joinedGroupId, authenticatedUser: { id: accountId }
    });
    await addActiveTurn(joinedGroupId, joinedFloor, "joined");

    const { deleteAccountAndOwnedGroups } = await import("./account-deletion-repository.js");
    assert.deepEqual(
      await deleteAccountAndOwnedGroups(pool, { id: accountId }),
      { deleted: true }
    );

    const account = await pool.query("SELECT 1 FROM users WHERE eitaa_user_id = $1", [accountId]);
    assert.equal(account.rowCount, 0);
    const groups = await pool.query(
      "SELECT id FROM groups WHERE id = ANY($1::uuid[])",
      [[ownedGroupId, joinedGroupId]]
    );
    assert.deepEqual(groups.rows.map(row => row.id).sort(), [joinedGroupId].sort(),
      "only the account-owned group should be deleted");
    for (const lease of leases) {
      const job = await pool.query(
        `SELECT state, group_id, participant_identity, livekit_room_name
         FROM group_audio_revocation_outbox WHERE lease_id = $1`,
        [lease.leaseId]
      );
      assert.equal(job.rowCount, 1, `${lease.label} group deletion must enqueue a revocation`);
      assert.equal(job.rows[0].state, "pending");
      assert.equal(job.rows[0].group_id, lease.groupId);
      assert.equal(job.rows[0].participant_identity, lease.participantIdentity);
      assert.equal(job.rows[0].livekit_room_name, lease.roomName);
    }
  } finally {
    await pool.query(
      "DELETE FROM group_audio_revocation_outbox WHERE group_id = ANY($1::uuid[])",
      [[ownedGroupId, joinedGroupId]]
    ).catch(() => {});
    await pool.query("DELETE FROM groups WHERE id = ANY($1::uuid[])", [[ownedGroupId, joinedGroupId]]).catch(() => {});
    await pool.query("DELETE FROM users WHERE eitaa_user_id = ANY($1::text[])", [[accountId, otherOwnerId]]).catch(() => {});
    await pool.end();
  }
});
