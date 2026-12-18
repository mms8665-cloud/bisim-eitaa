import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash, randomBytes } from "node:crypto";
import { createDatabasePool } from "./database.js";
import { runMigrations } from "./migrations-runner.js";
import { leaveGroup, MemberManagementError } from "./member-management-repository.js";

const enabled = Boolean(process.env.DATABASE_URL);

test("PostgreSQL integration: migrations and leaving a group", { skip: !enabled }, async () => {
  const pool = await createDatabasePool({
    databaseUrl: process.env.DATABASE_URL,
    sslMode: process.env.DATABASE_SSL || "disable"
  });
  assert.ok(pool, "PostgreSQL pool should be configured");
  const groupId = randomUUID();
  const ownerId = `it-owner-${randomUUID()}`;
  const memberId = `it-member-${randomUUID()}`;
  const inviteId = randomUUID();
  const inviteTokenHash = createHash("sha256").update(randomBytes(32)).digest("hex");

  try {
    await runMigrations(pool);
    await pool.query(
      "INSERT INTO users (eitaa_user_id, first_name) VALUES ($1, 'Integration Owner'), ($2, 'Integration Member')",
      [ownerId, memberId]
    );
    await pool.query(
      `INSERT INTO groups (id, name, category, visibility, created_by, owner_id)
       VALUES ($1, 'Integration test group', 'factory', 'private', $2, $2)`,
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
      [inviteId, groupId, inviteTokenHash, memberId, ownerId]
    );
    await pool.query(
      `INSERT INTO group_membership_requests (group_id, eitaa_user_id)
       VALUES ($1, $2)`,
      [groupId, memberId]
    );

    await assert.rejects(
      leaveGroup(pool, { groupId, authenticatedUser: { id: ownerId } }),
      (error) => error instanceof MemberManagementError &&
        error.code === "owner_must_transfer_first"
    );

    const result = await leaveGroup(pool, {
      groupId, authenticatedUser: { id: memberId }
    });
    assert.deepEqual(result, { groupId, eitaaUserId: memberId, left: true });

    const membership = await pool.query(
      "SELECT role, status FROM group_memberships WHERE group_id = $1 AND eitaa_user_id = $2",
      [groupId, memberId]
    );
    assert.deepEqual(membership.rows[0], { role: "member", status: "left" });

    const invite = await pool.query(
      "SELECT used_at FROM group_invites WHERE id = $1",
      [inviteId]
    );
    assert.ok(invite.rows[0].used_at, "unused invitations for the leaver must be invalidated");

    const request = await pool.query(
      "SELECT status, decided_by FROM group_membership_requests WHERE group_id = $1 AND eitaa_user_id = $2",
      [groupId, memberId]
    );
    assert.equal(request.rows[0].status, "rejected");
    assert.equal(request.rows[0].decided_by, memberId);

    const audit = await pool.query(
      "SELECT event_type FROM group_audit_log WHERE group_id = $1 AND actor_eitaa_user_id = $2",
      [groupId, memberId]
    );
    assert.ok(audit.rows.some((row) => row.event_type === "member_left"));
  } finally {
    await pool.query("DELETE FROM groups WHERE id = $1", [groupId]).catch(() => {});
    await pool.query(
      "DELETE FROM users WHERE eitaa_user_id = ANY($1::text[])",
      [[ownerId, memberId]]
    ).catch(() => {});
    await pool.end();
  }
});
