import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { createDatabasePool } from "./database.js";
import { runMigrations } from "./migrations-runner.js";
import { cleanupExpiredData } from "./maintenance.js";

const enabled = Boolean(process.env.DATABASE_URL);

test("PostgreSQL retention cleanup removes only records older than the retention window", {
  skip: !enabled
}, async () => {
  const pool = await createDatabasePool({
    databaseUrl: process.env.DATABASE_URL,
    sslMode: "disable"
  });
  const ownerId = `it-cleanup-owner-${crypto.randomUUID()}`;
  const inviteeId = `it-cleanup-invitee-${crypto.randomUUID()}`;
  const groupId = crypto.randomUUID();
  const oldSessionHash = crypto.randomBytes(32).toString("hex");
  const freshSessionHash = crypto.randomBytes(32).toString("hex");
  const oldInviteId = crypto.randomUUID();
  const freshInviteId = crypto.randomUUID();
  const oldInviteHash = crypto.randomBytes(32).toString("hex");
  const freshInviteHash = crypto.randomBytes(32).toString("hex");

  try {
    await runMigrations(pool);
    await pool.query(
      "INSERT INTO users (eitaa_user_id) VALUES ($1), ($2)",
      [ownerId, inviteeId]
    );
    await pool.query(
      `INSERT INTO groups
         (id, name, category, visibility, created_by, owner_id)
       VALUES ($1, 'Cleanup integration group', 'factory', 'private', $2, $2)`,
      [groupId, ownerId]
    );

    await pool.query(
      `INSERT INTO user_sessions
         (token_hash, eitaa_user_id, created_at, expires_at)
       VALUES
         ($1, $3, NOW() - INTERVAL '40 days', NOW() - INTERVAL '35 days'),
         ($2, $3, NOW(), NOW() + INTERVAL '7 days')`,
      [oldSessionHash, freshSessionHash, ownerId]
    );

    await pool.query(
      `INSERT INTO group_invites
         (id, group_id, token_hash, invited_eitaa_user_id, created_by, created_at, expires_at)
       VALUES
         ($1, $5, $2, $6, $7, NOW() - INTERVAL '42 days', NOW() - INTERVAL '35 days'),
         ($3, $5, $4, $6, $7, NOW(), NOW() + INTERVAL '7 days')`,
      [oldInviteId, oldInviteHash, freshInviteId, freshInviteHash, groupId, inviteeId, ownerId]
    );

    await pool.query(
      `INSERT INTO group_audit_log (group_id, actor_eitaa_user_id, event_type, details)
       VALUES ($1, $2, 'cleanup_test_marker', '{"test":true}'::jsonb)`,
      [groupId, ownerId]
    );

    const result = await cleanupExpiredData(pool);
    assert.deepEqual(result, {
      deletedSessions: 1,
      deletedInvitations: 1,
      retentionDays: 30
    });

    const sessions = await pool.query(
      "SELECT token_hash FROM user_sessions WHERE token_hash = ANY($1::char(64)[])",
      [[oldSessionHash, freshSessionHash]]
    );
    assert.deepEqual(sessions.rows.map((row) => row.token_hash.trim()), [freshSessionHash]);

    const invites = await pool.query(
      "SELECT id FROM group_invites WHERE id = ANY($1::uuid[]) ORDER BY id",
      [[oldInviteId, freshInviteId]]
    );
    assert.deepEqual(invites.rows.map((row) => row.id), [freshInviteId].sort());

    const audit = await pool.query(
      "SELECT event_type FROM group_audit_log WHERE group_id = $1 AND event_type = 'cleanup_test_marker'",
      [groupId]
    );
    assert.equal(audit.rowCount, 1);
  } finally {
    await pool.query("DELETE FROM groups WHERE id = $1", [groupId]).catch(() => {});
    await pool.query("DELETE FROM user_sessions WHERE eitaa_user_id = ANY($1::text[])", [[ownerId, inviteeId]]).catch(() => {});
    await pool.query("DELETE FROM users WHERE eitaa_user_id = ANY($1::text[])", [[ownerId, inviteeId]]).catch(() => {});
    await pool.end();
  }
});
