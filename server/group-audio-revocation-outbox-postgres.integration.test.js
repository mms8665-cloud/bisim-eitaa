import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { createDatabasePool } from "./database.js";
import { runMigrations } from "./migrations-runner.js";
import { claimGroupAudioFloor, releaseGroupAudioFloor, GroupAudioFloorError } from "./group-audio-floor-repository.js";

const enabled = Boolean(process.env.DATABASE_URL);
function newUserId() { return String(crypto.randomBytes(6).readUIntBE(0, 6) + 1); }

test("PostgreSQL revocation outbox survives floor, membership, group and suspension lifecycle changes", { skip: !enabled }, async () => {
  const pool = await createDatabasePool({ databaseUrl: process.env.DATABASE_URL, sslMode: "disable" });
  const groupId = crypto.randomUUID();
  const ownerId = newUserId(), memberId = newUserId(), otherId = newUserId();
  const createdLeaseIds = [];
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
    await pool.query(
      "UPDATE group_audio_floors SET livekit_participant_identity = $2 WHERE group_id = $1",
      [groupId, "opaque-participant-release"]
    );
    assert.deepEqual(
      await releaseGroupAudioFloor(pool, { groupId, authenticatedUser: { id: memberId }, leaseId: first.leaseId }),
      { groupId, released: true }
    );
    let job = await pool.query(
      "SELECT group_id, participant_identity, state FROM group_audio_revocation_outbox WHERE lease_id = $1",
      [first.leaseId]
    );
    assert.equal(job.rowCount, 1);
    assert.equal(job.rows[0].participant_identity, "opaque-participant-release");
    assert.equal(job.rows[0].state, "pending");

    await assert.rejects(
      claimGroupAudioFloor(pool, { groupId, authenticatedUser: { id: otherId } }),
      error => error instanceof GroupAudioFloorError && error.code === "floor_revocation_pending"
    );
    await pool.query(
      "UPDATE group_audio_revocation_outbox SET state = 'completed', completed_at = NOW(), updated_at = NOW() WHERE lease_id = $1",
      [first.leaseId]
    );
    const second = await claimGroupAudioFloor(pool, { groupId, authenticatedUser: { id: otherId } });
    createdLeaseIds.push(second.leaseId);
    await pool.query(
      "UPDATE group_audio_floors SET livekit_participant_identity = $2 WHERE group_id = $1",
      [groupId, "opaque-participant-membership"]
    );
    await pool.query("DELETE FROM group_memberships WHERE group_id = $1 AND eitaa_user_id = $2", [groupId, otherId]);
    job = await pool.query(
      "SELECT participant_identity, state FROM group_audio_revocation_outbox WHERE lease_id = $1",
      [second.leaseId]
    );
    assert.equal(job.rowCount, 1, "membership cascade must enqueue revocation");
    assert.equal(job.rows[0].participant_identity, "opaque-participant-membership");
    assert.equal(job.rows[0].state, "pending");

    await pool.query(
      "UPDATE group_audio_revocation_outbox SET state = 'completed', completed_at = NOW(), updated_at = NOW() WHERE lease_id = $1",
      [second.leaseId]
    );
    const third = await claimGroupAudioFloor(pool, { groupId, authenticatedUser: { id: memberId } });
    createdLeaseIds.push(third.leaseId);
    await pool.query(
      "UPDATE group_audio_floors SET livekit_participant_identity = $2 WHERE group_id = $1",
      [groupId, "opaque-participant-suspension"]
    );
    await pool.query("UPDATE groups SET status = 'suspended', updated_at = NOW() WHERE id = $1", [groupId]);
    job = await pool.query(
      "SELECT participant_identity, state FROM group_audio_revocation_outbox WHERE lease_id = $1",
      [third.leaseId]
    );
    assert.equal(job.rowCount, 1, "group suspension must enqueue revocation");
    assert.equal(job.rows[0].participant_identity, "opaque-participant-suspension");
    assert.equal(job.rows[0].state, "pending");

    await pool.query("DELETE FROM groups WHERE id = $1", [groupId]);
    const persisted = await pool.query(
      "SELECT lease_id, group_id, state FROM group_audio_revocation_outbox WHERE lease_id = ANY($1::uuid[]) ORDER BY lease_id",
      [createdLeaseIds]
    );
    assert.equal(persisted.rowCount, 3, "outbox rows must survive group deletion");
  } finally {
    await pool.query("DELETE FROM groups WHERE id = $1", [groupId]).catch(() => {});
    await pool.query("DELETE FROM users WHERE eitaa_user_id = ANY($1::text[])", [[ownerId, memberId, otherId]]).catch(() => {});
    await pool.end();
  }
});
