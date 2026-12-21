import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { createDatabasePool } from "./database.js";
import { runMigrations } from "./migrations-runner.js";
import { claimGroupAudioFloor, renewGroupAudioFloor, releaseGroupAudioFloor, GroupAudioFloorError }
  from "./group-audio-floor-repository.js";
import { manageGroupMember, leaveGroup } from "./member-management-repository.js";
const enabled = Boolean(process.env.DATABASE_URL);
function newUserId() { return String(crypto.randomBytes(6).readUIntBE(0, 6) + 1); }
test("PostgreSQL audio floor serializes simultaneous speakers and releases on membership loss", { skip: !enabled }, async () => {
  const pool = await createDatabasePool({ databaseUrl: process.env.DATABASE_URL, sslMode: "disable" });
  const groupId = crypto.randomUUID(), ownerId = newUserId(), firstId = newUserId(), secondId = newUserId();
  try {
    await runMigrations(pool);
    await pool.query("INSERT INTO users (eitaa_user_id, first_name) VALUES ($1, 'Owner'), ($2, 'Speaker one'), ($3, 'Speaker two')",
      [ownerId, firstId, secondId]);
    await pool.query(`INSERT INTO groups (id, name, category, visibility, created_by, owner_id, max_members, status)
      VALUES ($1, 'Audio floor test', 'factory', 'private', $2, $2, 20, 'active')`, [groupId, ownerId]);
    await pool.query(`INSERT INTO group_memberships (group_id, eitaa_user_id, role, status)
      VALUES ($1, $2, 'owner', 'active'), ($1, $3, 'member', 'active'), ($1, $4, 'member', 'active')`,
      [groupId, ownerId, firstId, secondId]);
    const outcomes = await Promise.allSettled([
      claimGroupAudioFloor(pool, { groupId, authenticatedUser: { id: firstId } }),
      claimGroupAudioFloor(pool, { groupId, authenticatedUser: { id: secondId } })
    ]);
    const winners = outcomes.filter(x => x.status === "fulfilled"), losers = outcomes.filter(x => x.status === "rejected");
    assert.equal(winners.length, 1, "exactly one concurrent request must acquire the floor");
    assert.equal(losers.length, 1);
    assert.ok(losers[0].reason instanceof GroupAudioFloorError);
    assert.equal(losers[0].reason.code, "floor_busy");
    const lease = winners[0].value;
    const renewed = await renewGroupAudioFloor(pool, { groupId, authenticatedUser: { id: lease.holderEitaaUserId }, leaseId: lease.leaseId });
    assert.equal(renewed.leaseId, lease.leaseId);
    assert.deepEqual(await releaseGroupAudioFloor(pool, { groupId, authenticatedUser: { id: lease.holderEitaaUserId }, leaseId: crypto.randomUUID() }),
      { groupId, released: false });
    assert.deepEqual(await releaseGroupAudioFloor(pool, { groupId, authenticatedUser: { id: lease.holderEitaaUserId }, leaseId: lease.leaseId }),
      { groupId, released: true });

    const nextId = lease.holderEitaaUserId === firstId ? secondId : firstId;
    const expiringLease = await claimGroupAudioFloor(pool, {
      groupId, authenticatedUser: { id: lease.holderEitaaUserId }
    });
    await pool.query(
      "UPDATE group_audio_floors SET created_at = NOW() - INTERVAL '20 seconds', expires_at = NOW() - INTERVAL '1 second', updated_at = NOW() WHERE group_id = $1",
      [groupId]
    );
    const nextLease = await claimGroupAudioFloor(pool, { groupId, authenticatedUser: { id: nextId } });
    await assert.rejects(
      renewGroupAudioFloor(pool, {
        groupId, authenticatedUser: { id: lease.holderEitaaUserId }, leaseId: expiringLease.leaseId
      }),
      error => error instanceof GroupAudioFloorError && error.code === "floor_lease_not_found"
    );
    assert.deepEqual(await releaseGroupAudioFloor(pool, {
      groupId, authenticatedUser: { id: lease.holderEitaaUserId }, leaseId: expiringLease.leaseId
    }), { groupId, released: false });

    await pool.query("DELETE FROM group_memberships WHERE group_id = $1 AND eitaa_user_id = $2", [groupId, nextId]);
    let floor = await pool.query("SELECT group_id FROM group_audio_floors WHERE group_id = $1", [groupId]);
    assert.equal(floor.rowCount, 0, "deleting a membership must cascade its floor lease");
    assert.deepEqual(await releaseGroupAudioFloor(pool, { groupId, authenticatedUser: { id: nextId }, leaseId: nextLease.leaseId }),
      { groupId, released: false });

    const bannedLease = await claimGroupAudioFloor(pool, { groupId, authenticatedUser: { id: lease.holderEitaaUserId } });
    await manageGroupMember(pool, {
      groupId, targetEitaaUserId: lease.holderEitaaUserId, action: "ban",
      authenticatedUser: { id: ownerId }
    });
    floor = await pool.query("SELECT group_id FROM group_audio_floors WHERE group_id = $1", [groupId]);
    assert.equal(floor.rowCount, 0, "banning the active speaker must release the floor");
    const banned = await pool.query("SELECT status FROM group_memberships WHERE group_id = $1 AND eitaa_user_id = $2",
      [groupId, lease.holderEitaaUserId]);
    assert.equal(banned.rows[0]?.status, "banned");
    assert.deepEqual(await releaseGroupAudioFloor(pool, {
      groupId, authenticatedUser: { id: lease.holderEitaaUserId }, leaseId: bannedLease.leaseId
    }), { groupId, released: false });

    await pool.query("INSERT INTO group_memberships (group_id, eitaa_user_id, role, status) VALUES ($1, $2, 'member', 'active')",
      [groupId, nextId]);
    const leavingLease = await claimGroupAudioFloor(pool, { groupId, authenticatedUser: { id: nextId } });
    await leaveGroup(pool, { groupId, authenticatedUser: { id: nextId } });
    floor = await pool.query("SELECT group_id FROM group_audio_floors WHERE group_id = $1", [groupId]);
    assert.equal(floor.rowCount, 0, "leaving while holding the floor must release the lease");
    const left = await pool.query("SELECT status FROM group_memberships WHERE group_id = $1 AND eitaa_user_id = $2",
      [groupId, nextId]);
    assert.equal(left.rows[0]?.status, "left");
    assert.deepEqual(await releaseGroupAudioFloor(pool, {
      groupId, authenticatedUser: { id: nextId }, leaseId: leavingLease.leaseId
    }), { groupId, released: false });
  } finally {
    await pool.query("DELETE FROM groups WHERE id = $1", [groupId]).catch(() => {});
    await pool.query("DELETE FROM users WHERE eitaa_user_id = ANY($1::text[])", [[ownerId, firstId, secondId]]).catch(() => {});
    await pool.end();
  }
});
