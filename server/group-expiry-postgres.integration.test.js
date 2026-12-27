import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { createDatabasePool } from "./database.js";
import { runMigrations } from "./migrations-runner.js";
import { processGroupExpiryBatch, createDueGroupExpiryReminders } from "./group-expiry.js";

const enabled = Boolean(process.env.DATABASE_URL);

test("PostgreSQL expiry deletes group data but preserves audio identity and pending revocations", {
  skip: !enabled
}, async () => {
  const pool = await createDatabasePool({ databaseUrl: process.env.DATABASE_URL, sslMode: "disable" });
  const ownerId = "it-expiry-owner-" + crypto.randomUUID();
  const memberId = "it-expiry-member-" + crypto.randomUUID();
  const groupId = crypto.randomUUID();
  const turnId = crypto.randomUUID();
  const leaseId = crypto.randomUUID();
  const participantId = crypto.randomUUID();
  const participantIdentity = "bisim-" + crypto.randomUUID();
  const roomName = "bisim-turn-" + crypto.randomUUID();
  const inviteId = crypto.randomUUID();
  const inviteHash = crypto.randomBytes(32).toString("hex");

  try {
    await runMigrations(pool);
    await pool.query("INSERT INTO users (eitaa_user_id) VALUES ($1), ($2)", [ownerId, memberId]);
    await pool.query(
      `INSERT INTO groups
         (id, name, category, visibility, created_by, owner_id, expires_at)
       VALUES ($1, 'Expired integration group', 'factory', 'private', $2, $2, NOW() - INTERVAL '1 minute')`,
      [groupId, ownerId]
    );
    await pool.query(
      `INSERT INTO group_memberships (group_id, eitaa_user_id, role, status)
       VALUES ($1, $2, 'owner', 'active'), ($1, $3, 'member', 'active')`,
      [groupId, ownerId, memberId]
    );
    await pool.query(
      `INSERT INTO group_invites
         (id, group_id, token_hash, invited_eitaa_user_id, created_by, expires_at)
       VALUES ($1, $2, $3, $4, $5, NOW() + INTERVAL '1 day')`,
      [inviteId, groupId, inviteHash, memberId, ownerId]
    );
    await pool.query(
      `INSERT INTO group_audit_log (group_id, actor_eitaa_user_id, event_type, details)
       VALUES ($1, $2, 'expiry_test_marker', '{"private":"payload"}'::jsonb)`,
      [groupId, ownerId]
    );
    await pool.query(
      `INSERT INTO group_audio_turns
         (turn_id, group_id, lease_id, participant_identity, room_name, state, activated_at)
       VALUES ($1, $2, $3, $4, $5, 'active', NOW())`,
      [turnId, groupId, leaseId, participantIdentity, roomName]
    );
    await pool.query(
      `INSERT INTO group_audio_turn_participants
         (participant_id, turn_id, group_id, lease_id, room_name,
          member_eitaa_user_id, participant_identity, role)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'speaker')`,
      [participantId, turnId, groupId, leaseId, roomName, ownerId, participantIdentity]
    );
    await pool.query(
      `INSERT INTO group_audio_floors
         (group_id, holder_eitaa_user_id, lease_id, expires_at,
          livekit_participant_identity, livekit_room_name, turn_id)
       VALUES ($1, $2, $3, NOW() + INTERVAL '1 minute', $4, $5, $6)`,
      [groupId, ownerId, leaseId, participantIdentity, roomName, turnId]
    );

    const result = await processGroupExpiryBatch(pool);
    assert.equal(result.deletedGroups, 1);

    const group = await pool.query("SELECT id FROM groups WHERE id = $1", [groupId]);
    const memberships = await pool.query("SELECT 1 FROM group_memberships WHERE group_id = $1", [groupId]);
    const invites = await pool.query("SELECT 1 FROM group_invites WHERE id = $1", [inviteId]);
    const audit = await pool.query("SELECT 1 FROM group_audit_log WHERE group_id = $1", [groupId]);
    const participants = await pool.query("SELECT 1 FROM group_audio_turn_participants WHERE turn_id = $1", [turnId]);
    const turn = await pool.query("SELECT state, room_name FROM group_audio_turns WHERE turn_id = $1", [turnId]);
    const revocations = await pool.query(
      "SELECT state, livekit_room_name, participant_identity FROM group_audio_revocation_outbox WHERE group_id = $1",
      [groupId]
    );
    const notice = await pool.query(
      "SELECT kind, recipient_eitaa_user_id, group_id, body FROM user_notifications WHERE recipient_eitaa_user_id = $1 AND kind = 'group_expired'",
      [ownerId]
    );

    assert.equal(group.rowCount, 0);
    assert.equal(memberships.rowCount, 0);
    assert.equal(invites.rowCount, 0);
    assert.equal(audit.rowCount, 0);
    assert.equal(participants.rowCount, 0);
    assert.equal(turn.rows[0].state, "ended");
    assert.equal(turn.rows[0].room_name, roomName);
    assert.equal(revocations.rowCount, 1);
    assert.equal(revocations.rows[0].state, "pending");
    assert.equal(revocations.rows[0].livekit_room_name, roomName);
    assert.equal(revocations.rows[0].participant_identity, participantIdentity);
    assert.equal(notice.rows[0].kind, "group_expired");
    assert.equal(notice.rows[0].recipient_eitaa_user_id, ownerId);
    assert.equal(notice.rows[0].group_id, null);
    assert.match(notice.rows[0].body, /گروه و اطلاعات مربوط به آن حذف شد/);
    assert.doesNotMatch(notice.rows[0].body, /Expired integration group/);
    const linkedNotices = await pool.query("SELECT 1 FROM user_notifications WHERE group_id = $1", [groupId]);
    assert.equal(linkedNotices.rowCount, 0);
  } finally {
    await pool.query("DELETE FROM user_notifications WHERE recipient_eitaa_user_id = ANY($1::text[])", [[ownerId, memberId]]).catch(() => {});
    await pool.query("DELETE FROM group_audio_revocation_outbox WHERE group_id = $1", [groupId]).catch(() => {});
    await pool.query("DELETE FROM group_audio_turns WHERE turn_id = $1", [turnId]).catch(() => {});
    await pool.query("DELETE FROM users WHERE eitaa_user_id = ANY($1::text[])", [[ownerId, memberId]]).catch(() => {});
    await pool.end();
  }
});


test("PostgreSQL creates exactly one reminder in each of the three daily expiry windows", {
  skip: !enabled
}, async () => {
  const pool = await createDatabasePool({ databaseUrl: process.env.DATABASE_URL, sslMode: "disable" });
  const fixtures = [
    { daysRemaining: "2 days 12 hours", expectedDay: 3 },
    { daysRemaining: "1 day 12 hours", expectedDay: 2 },
    { daysRemaining: "12 hours", expectedDay: 1 }
  ].map(item => ({
    ...item,
    ownerId: "it-reminder-owner-" + crypto.randomUUID(),
    groupId: crypto.randomUUID()
  }));

  try {
    await runMigrations(pool);
    for (const fixture of fixtures) {
      await pool.query("INSERT INTO users (eitaa_user_id) VALUES ($1)", [fixture.ownerId]);
      await pool.query(
        `INSERT INTO groups
           (id, name, category, visibility, created_by, owner_id, expires_at)
         VALUES ($1, 'Reminder window integration group', 'factory', 'private', $2, $2,
                 NOW() + $3::interval)`,
        [fixture.groupId, fixture.ownerId, fixture.daysRemaining]
      );
    }

    const created = await createDueGroupExpiryReminders(pool);
    assert.equal(created, 3);

    for (const fixture of fixtures) {
      const notices = await pool.query(
        "SELECT event_key FROM user_notifications WHERE group_id = $1 ORDER BY event_key",
        [fixture.groupId]
      );
      assert.equal(notices.rowCount, 1);
      assert.ok(notices.rows[0].event_key.endsWith(":day-" + fixture.expectedDay));
    }

    // Re-running the worker in the same daily window must not duplicate notices.
    assert.equal(await createDueGroupExpiryReminders(pool), 0);
  } finally {
    const ownerIds = fixtures.map(fixture => fixture.ownerId);
    const groupIds = fixtures.map(fixture => fixture.groupId);
    await pool.query("DELETE FROM user_notifications WHERE recipient_eitaa_user_id = ANY($1::text[])", [ownerIds]).catch(() => {});
    await pool.query("DELETE FROM groups WHERE id = ANY($1::uuid[])", [groupIds]).catch(() => {});
    await pool.query("DELETE FROM users WHERE eitaa_user_id = ANY($1::text[])", [ownerIds]).catch(() => {});
    await pool.end();
  }
});
