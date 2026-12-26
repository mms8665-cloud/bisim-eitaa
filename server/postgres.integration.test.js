import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, createHash, randomBytes } from "node:crypto";
import { createDatabasePool } from "./database.js";
import { runMigrations } from "./migrations-runner.js";
import { leaveGroup, listRemovedGroupMembers, listBannedGroupMembers, MemberManagementError } from "./member-management-repository.js";
import { listActiveGroupMembers } from "./group-members-repository.js";
import { createGroupInDatabase, findGroupOwnedByUser } from "./groups-repository.js";
import { decideMembershipRequest, listPendingMembershipRequests, MembershipRequestError } from "./membership-requests-repository.js";
import { createGroupInvite, acceptGroupInvite, GroupInviteError } from "./invites-repository.js";
import { createSessionInDatabase, findSessionUser, hashSessionToken, revokeSession } from "./sessions-repository.js";

const enabled = Boolean(process.env.DATABASE_URL);


test("PostgreSQL integration: concurrent membership approvals cannot exceed the 20-member group limit", {
  skip: !enabled
}, async () => {
  const pool = await createDatabasePool({
    databaseUrl: process.env.DATABASE_URL,
    sslMode: process.env.DATABASE_SSL || "disable"
  });
  assert.ok(pool, "PostgreSQL pool should be configured");

  const groupId = randomUUID();
  const ownerId = `it-capacity-owner-${randomUUID()}`;
  const fillerIds = Array.from({ length: 18 }, () => `it-capacity-filler-${randomUUID()}`);
  const applicantIds = Array.from({ length: 2 }, () => `it-capacity-applicant-${randomUUID()}`);
  const allUserIds = [ownerId, ...fillerIds, ...applicantIds];

  try {
    await runMigrations(pool);
    await pool.query(
      "INSERT INTO users (eitaa_user_id, first_name) SELECT value, 'Capacity concurrency test' FROM unnest($1::text[]) AS value",
      [allUserIds]
    );
    await pool.query(
      `INSERT INTO groups (id, name, category, visibility, created_by, owner_id)
       VALUES ($1, 'Concurrent capacity group', 'factory', 'public', $2, $2)`,
      [groupId, ownerId]
    );
    await pool.query(
      "INSERT INTO group_memberships (group_id, eitaa_user_id, role, status) VALUES ($1, $2, 'owner', 'active')",
      [groupId, ownerId]
    );
    await pool.query(
      "INSERT INTO group_memberships (group_id, eitaa_user_id, role, status) SELECT $1, value, 'member', 'active' FROM unnest($2::text[]) AS value",
      [groupId, fillerIds]
    );

    const before = await pool.query(
      "SELECT COUNT(*)::int AS count FROM group_memberships WHERE group_id = $1 AND status = 'active'",
      [groupId]
    );
    assert.equal(before.rows[0].count, 19, "the race must begin with exactly one free member slot");

    const requestRows = await pool.query(
      "INSERT INTO group_membership_requests (group_id, eitaa_user_id) SELECT $1, value FROM unnest($2::text[]) AS value RETURNING id, eitaa_user_id",
      [groupId, applicantIds]
    );
    assert.equal(requestRows.rowCount, 2);
    const requestByApplicant = new Map(
      requestRows.rows.map((row) => [row.eitaa_user_id, row.id])
    );

    const outcomes = await Promise.allSettled(
      applicantIds.map((applicantId) => decideMembershipRequest(pool, {
        groupId,
        requestId: requestByApplicant.get(applicantId),
        authenticatedUser: { id: ownerId },
        decision: "approve"
      }))
    );

    const succeeded = outcomes.filter((outcome) => outcome.status === "fulfilled");
    const failed = outcomes.filter((outcome) => outcome.status === "rejected");
    assert.equal(succeeded.length, 1, "exactly one concurrent approval may use the final slot");
    assert.equal(failed.length, 1, "the other concurrent approval must be rejected");
    assert.equal(succeeded[0].value.memberAdded, true);
    assert.ok(
      failed[0].reason instanceof MembershipRequestError &&
      failed[0].reason.code === "group_full",
      "the losing approval must fail with group_full"
    );

    const after = await pool.query(
      "SELECT COUNT(*)::int AS count FROM group_memberships WHERE group_id = $1 AND status = 'active'",
      [groupId]
    );
    assert.equal(after.rows[0].count, 20, "concurrent approvals must never exceed 20 active members");

    const decisions = await pool.query(
      "SELECT status, COUNT(*)::int AS count FROM group_membership_requests WHERE group_id = $1 GROUP BY status",
      [groupId]
    );
    const decisionCounts = Object.fromEntries(decisions.rows.map((row) => [row.status, row.count]));
    assert.equal(decisionCounts.approved, 1);
    assert.equal(decisionCounts.pending, 1,
      "the capacity-rejected request must remain pending for a later decision");
  } finally {
    await pool.query("DELETE FROM groups WHERE id = $1", [groupId]).catch(() => {});
    await pool.query(
      "DELETE FROM users WHERE eitaa_user_id = ANY($1::text[])",
      [allUserIds]
    ).catch(() => {});
    await pool.end();
  }
});

test("PostgreSQL integration: concurrent invitation acceptance cannot exceed the 20-member group limit", {
  skip: !enabled
}, async () => {
  const pool = await createDatabasePool({
    databaseUrl: process.env.DATABASE_URL,
    sslMode: process.env.DATABASE_SSL || "disable"
  });
  assert.ok(pool, "PostgreSQL pool should be configured");

  const groupId = randomUUID();
  const ownerId = `it-invite-capacity-owner-${randomUUID()}`;
  const fillerIds = Array.from({ length: 18 }, () => `it-invite-capacity-filler-${randomUUID()}`);
  const inviteeIds = Array.from({ length: 2 }, () => `it-invite-capacity-user-${randomUUID()}`);
  const allUserIds = [ownerId, ...fillerIds, ...inviteeIds];

  try {
    await runMigrations(pool);
    await pool.query(
      "INSERT INTO users (eitaa_user_id, first_name) SELECT value, 'Invite capacity concurrency test' FROM unnest($1::text[]) AS value",
      [allUserIds]
    );
    await pool.query(
      `INSERT INTO groups (id, name, category, visibility, created_by, owner_id)
       VALUES ($1, 'Concurrent invite capacity group', 'factory', 'public', $2, $2)`,
      [groupId, ownerId]
    );
    await pool.query(
      "INSERT INTO group_memberships (group_id, eitaa_user_id, role, status) VALUES ($1, $2, 'owner', 'active')",
      [groupId, ownerId]
    );
    await pool.query(
      "INSERT INTO group_memberships (group_id, eitaa_user_id, role, status) SELECT $1, value, 'member', 'active' FROM unnest($2::text[]) AS value",
      [groupId, fillerIds]
    );

    const before = await pool.query(
      "SELECT COUNT(*)::int AS count FROM group_memberships WHERE group_id = $1 AND status = 'active'",
      [groupId]
    );
    assert.equal(before.rows[0].count, 19, "the race must begin with exactly one free member slot");

    const invitations = await Promise.all(inviteeIds.map((inviteeId) =>
      createGroupInvite(pool, {
        groupId,
        authenticatedUser: { id: ownerId },
        invitedEitaaUserId: inviteeId
      })
    ));
    assert.equal(invitations.length, 2);

    const outcomes = await Promise.allSettled(
      invitations.map((invitation, index) => acceptGroupInvite(pool, {
        token: invitation.token,
        authenticatedUser: { id: inviteeIds[index] }
      }))
    );

    const succeeded = outcomes.filter((outcome) => outcome.status === "fulfilled");
    const failed = outcomes.filter((outcome) => outcome.status === "rejected");
    assert.equal(succeeded.length, 1, "exactly one concurrent invitation may use the final slot");
    assert.equal(failed.length, 1, "the other concurrent invitation must be rejected");
    assert.equal(succeeded[0].value.joined, true);
    assert.ok(
      failed[0].reason instanceof GroupInviteError &&
      failed[0].reason.code === "group_full",
      "the losing invitation must fail with group_full"
    );

    const after = await pool.query(
      "SELECT COUNT(*)::int AS count FROM group_memberships WHERE group_id = $1 AND status = 'active'",
      [groupId]
    );
    assert.equal(after.rows[0].count, 20, "concurrent invitation acceptance must never exceed 20 active members");

    const inviteStates = await pool.query(
      "SELECT invited_eitaa_user_id, used_at FROM group_invites WHERE group_id = $1 ORDER BY invited_eitaa_user_id",
      [groupId]
    );
    assert.equal(inviteStates.rowCount, 2);
    const usedCount = inviteStates.rows.filter((row) => row.used_at !== null).length;
    assert.equal(usedCount, 1, "only the successful invitation may be consumed");
  } finally {
    await pool.query("DELETE FROM groups WHERE id = $1", [groupId]).catch(() => {});
    await pool.query(
      "DELETE FROM users WHERE eitaa_user_id = ANY($1::text[])",
      [allUserIds]
    ).catch(() => {});
    await pool.end();
  }
});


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

    const groupCapacity = await pool.query(
      "SELECT max_members FROM groups WHERE id = $1",
      [groupId]
    );
    assert.equal(groupCapacity.rows[0].max_members, 20);
    await assert.rejects(
      pool.query("UPDATE groups SET max_members = 50 WHERE id = $1", [groupId]),
      error => error.constraint === "groups_max_members_exactly_20"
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


test("PostgreSQL integration: account-bound, hashed, single-use invitations", { skip: !enabled }, async () => {
  const pool = await createDatabasePool({
    databaseUrl: process.env.DATABASE_URL,
    sslMode: process.env.DATABASE_SSL || "disable"
  });
  assert.ok(pool, "PostgreSQL pool should be configured");
  const groupId = randomUUID();
  const ownerId = `it-invite-owner-${randomUUID()}`;
  const invitedId = `it-invite-target-${randomUUID()}`;
  const otherId = `it-invite-other-${randomUUID()}`;
  const token = randomBytes(32).toString("base64url");
  const expectedHash = createHash("sha256").update(token).digest("hex");

  try {
    await runMigrations(pool);
    await pool.query(
      "INSERT INTO users (eitaa_user_id, first_name) VALUES ($1, 'Invite Owner'), ($2, 'Other Account')",
      [ownerId, otherId]
    );
    await pool.query(
      `INSERT INTO groups (id, name, category, visibility, created_by, owner_id)
       VALUES ($1, 'Invite integration group', 'factory', 'private', $2, $2)`,
      [groupId, ownerId]
    );
    await pool.query(
      "INSERT INTO group_memberships (group_id, eitaa_user_id, role, status) VALUES ($1, $2, 'owner', 'active')",
      [groupId, ownerId]
    );

    const invite = await createGroupInvite(pool, {
      groupId,
      authenticatedUser: { id: ownerId },
      invitedEitaaUserId: invitedId
    }, { tokenFactory: () => token });
    assert.equal(invite.token, token);
    assert.equal(invite.invitedEitaaUserId, invitedId);
    const targetBeforeLogin = await pool.query(
      "SELECT eitaa_user_id FROM users WHERE eitaa_user_id = $1",
      [invitedId]
    );
    assert.equal(targetBeforeLogin.rowCount, 0,
      "creating an invitation must not create a placeholder user");

    const stored = await pool.query(
      "SELECT token_hash, invited_eitaa_user_id, used_at FROM group_invites WHERE id = $1",
      [invite.id]
    );
    assert.equal(stored.rows[0].token_hash, expectedHash);
    assert.notEqual(stored.rows[0].token_hash, token);
    assert.equal(stored.rows[0].invited_eitaa_user_id, invitedId);
    assert.equal(stored.rows[0].used_at, null);

    await assert.rejects(
      acceptGroupInvite(pool, {
        token,
        authenticatedUser: { id: otherId }
      }),
      error => error instanceof GroupInviteError && error.code === "invite_wrong_account"
    );

    // Simulate the account row created by a successful verified Eitaa sign-in.
    await pool.query(
      "INSERT INTO users (eitaa_user_id, first_name) VALUES ($1, 'Invite Target')",
      [invitedId]
    );
    const accepted = await acceptGroupInvite(pool, {
      token,
      authenticatedUser: { id: invitedId }
    });
    assert.deepEqual(accepted, {
      groupId,
      groupName: "Invite integration group",
      role: "member",
      joined: true
    });

    await assert.rejects(
      acceptGroupInvite(pool, {
        token,
        authenticatedUser: { id: invitedId }
      }),
      error => error instanceof GroupInviteError && error.code === "invite_already_used"
    );

    const membership = await pool.query(
      "SELECT role, status FROM group_memberships WHERE group_id = $1 AND eitaa_user_id = $2",
      [groupId, invitedId]
    );
    assert.deepEqual(membership.rows[0], { role: "member", status: "active" });
    const used = await pool.query(
      "SELECT used_at FROM group_invites WHERE id = $1",
      [invite.id]
    );
    assert.ok(used.rows[0].used_at);
  } finally {
    await pool.query("DELETE FROM groups WHERE id = $1", [groupId]).catch(() => {});
    await pool.query(
      "DELETE FROM users WHERE eitaa_user_id = ANY($1::text[])",
      [[ownerId, invitedId, otherId]]
    ).catch(() => {});
    await pool.end();
  }
});


test("PostgreSQL integration: owner/deputy permissions, bans, and ownership transfer", { skip: !enabled }, async () => {
  const pool = await createDatabasePool({
    databaseUrl: process.env.DATABASE_URL,
    sslMode: process.env.DATABASE_SSL || "disable"
  });
  assert.ok(pool, "PostgreSQL pool should be configured");
  const groupId = randomUUID();
  const ownerId = `it-owner-${randomUUID()}`;
  const deputyId = `it-deputy-${randomUUID()}`;
  const secondDeputyId = `it-deputy2-${randomUUID()}`;
  const ordinaryId = `it-ordinary-${randomUUID()}`;
  const removedId = `it-removed-${randomUUID()}`;
  const requesterId = `it-requester-${randomUUID()}`;
  let replacementGroupId = null;
  const deputyOwnedGroupId = randomUUID();

  try {
    await runMigrations(pool);
    await pool.query(
      "INSERT INTO users (eitaa_user_id, first_name) VALUES ($1, 'Integration Owner'), ($2, 'Integration Deputy'), ($3, 'Integration Deputy Two'), ($4, 'Integration Ordinary'), ($5, 'Integration Removed'), ($6, 'Integration Requester')",
      [ownerId, deputyId, secondDeputyId, ordinaryId, removedId, requesterId]
    );
    await pool.query(
      `INSERT INTO groups (id, name, category, visibility, created_by, owner_id)
       VALUES ($1, 'Role integration group', 'factory', 'private', $2, $2)`,
      [groupId, ownerId]
    );
    await pool.query(
      `INSERT INTO group_memberships (group_id, eitaa_user_id, role, status)
       VALUES ($1, $2, 'owner', 'active'),
              ($1, $3, 'member', 'active'),
              ($1, $4, 'deputy', 'active'),
              ($1, $5, 'member', 'active'),
              ($1, $6, 'member', 'removed')`,
      [groupId, ownerId, deputyId, secondDeputyId, ordinaryId, removedId]
    );
    const pendingRequest = await pool.query(
      "INSERT INTO group_membership_requests (group_id, eitaa_user_id) VALUES ($1, $2) RETURNING id",
      [groupId, requesterId]
    );

    const { manageGroupMember, MemberManagementError } =
      await import("./member-management-repository.js");

    const activeRoster = await listActiveGroupMembers(pool, {
      groupId, authenticatedUser: { id: ownerId }
    });
    assert.equal(activeRoster.activeMembers, 4);
    assert.deepEqual(activeRoster.members.map(member => member.eitaaUserId).sort(),
      [ownerId, deputyId, secondDeputyId, ordinaryId].sort());
    assert.equal(await listActiveGroupMembers(pool, {
      groupId, authenticatedUser: { id: removedId }
    }), null);
    assert.equal(await listActiveGroupMembers(pool, {
      groupId, authenticatedUser: { id: requesterId }
    }), null);

    const ownerRequests = await listPendingMembershipRequests(pool, {
      groupId, authenticatedUser: { id: ownerId }
    });
    assert.deepEqual(ownerRequests.requests.map(request => request.id), [pendingRequest.rows[0].id]);
    assert.equal(ownerRequests.nextOffset, null);
    const deputyRequests = await listPendingMembershipRequests(pool, {
      groupId, authenticatedUser: { id: secondDeputyId }
    });
    assert.deepEqual(deputyRequests.requests.map(request => request.id), [pendingRequest.rows[0].id]);
    assert.equal(deputyRequests.nextOffset, null);
    await assert.rejects(
      listPendingMembershipRequests(pool, {
        groupId, authenticatedUser: { id: ordinaryId }
      }),
      error => error instanceof MembershipRequestError &&
        error.code === "request_permission_denied"
    );

    const removedSeed = await pool.query(
      "SELECT eitaa_user_id, status FROM group_memberships WHERE group_id = $1 AND eitaa_user_id = $2",
      [groupId, removedId]
    );
    assert.deepEqual(removedSeed.rows[0], { eitaa_user_id: removedId, status: "removed" });
    const removedOwner = await listRemovedGroupMembers(pool, {
      groupId, authenticatedUser: { id: ownerId }
    });
    assert.deepEqual(removedOwner.members.map(member => member.eitaaUserId), [removedId]);
    await assert.rejects(
      listRemovedGroupMembers(pool, { groupId, authenticatedUser: { id: ordinaryId } }),
      error => error instanceof MemberManagementError &&
        error.code === "removed_members_permission_denied"
    );

    const promoted = await manageGroupMember(pool, {
      groupId, authenticatedUser: { id: ownerId },
      targetEitaaUserId: deputyId, action: "promote_deputy"
    });
    assert.equal(promoted.completed, true);
    const removedDeputy = await listRemovedGroupMembers(pool, {
      groupId, authenticatedUser: { id: deputyId }
    });
    assert.deepEqual(removedDeputy.members.map(member => member.eitaaUserId), [removedId]);
    await assert.rejects(
      listBannedGroupMembers(pool, { groupId, authenticatedUser: { id: deputyId } }),
      error => error instanceof MemberManagementError &&
        error.code === "banned_members_permission_denied"
    );

    const promotedOrdinary = await manageGroupMember(pool, {
      groupId, authenticatedUser: { id: ownerId },
      targetEitaaUserId: ordinaryId, action: "promote_deputy"
    });
    assert.equal(promotedOrdinary.completed, true);
    const demotedOrdinary = await manageGroupMember(pool, {
      groupId, authenticatedUser: { id: ownerId },
      targetEitaaUserId: ordinaryId, action: "demote_deputy"
    });
    assert.equal(demotedOrdinary.completed, true);
    const ordinaryAfterDemotion = await pool.query(
      "SELECT role, status FROM group_memberships WHERE group_id = $1 AND eitaa_user_id = $2",
      [groupId, ordinaryId]
    );
    assert.deepEqual(ordinaryAfterDemotion.rows[0], { role: "member", status: "active" });

    await assert.rejects(
      manageGroupMember(pool, {
        groupId, authenticatedUser: { id: deputyId },
        targetEitaaUserId: secondDeputyId, action: "ban"
      }),
      error => error instanceof MemberManagementError &&
        error.code === "deputy_cannot_manage_manager"
    );

    await assert.rejects(
      manageGroupMember(pool, {
        groupId, authenticatedUser: { id: deputyId },
        targetEitaaUserId: secondDeputyId, action: "remove"
      }),
      error => error instanceof MemberManagementError &&
        error.code === "deputy_cannot_manage_manager"
    );
    await assert.rejects(
      manageGroupMember(pool, {
        groupId, authenticatedUser: { id: deputyId },
        targetEitaaUserId: ownerId, action: "remove"
      }),
      error => error instanceof MemberManagementError &&
        error.code === "cannot_manage_group_owner"
    );

    const banned = await manageGroupMember(pool, {
      groupId, authenticatedUser: { id: deputyId },
      targetEitaaUserId: ordinaryId, action: "ban"
    });
    assert.equal(banned.completed, true);

    const bannedOwner = await listBannedGroupMembers(pool, {
      groupId, authenticatedUser: { id: ownerId }
    });
    assert.deepEqual(bannedOwner.members.map(member => member.eitaaUserId), [ordinaryId]);

    const ordinary = await pool.query(
      "SELECT role, status FROM group_memberships WHERE group_id = $1 AND eitaa_user_id = $2",
      [groupId, ordinaryId]
    );
    assert.deepEqual(ordinary.rows[0], { role: "member", status: "banned" });
    assert.equal(await listActiveGroupMembers(pool, {
      groupId, authenticatedUser: { id: ordinaryId }
    }), null);

    const unbanned = await manageGroupMember(pool, {
      groupId, authenticatedUser: { id: ownerId },
      targetEitaaUserId: ordinaryId, action: "unban"
    });
    assert.equal(unbanned.completed, true);

    const afterUnban = await pool.query(
      "SELECT role, status FROM group_memberships WHERE group_id = $1 AND eitaa_user_id = $2",
      [groupId, ordinaryId]
    );
    assert.deepEqual(afterUnban.rows[0], { role: "member", status: "removed" });
    const bannedAfterUnban = await listBannedGroupMembers(pool, {
      groupId, authenticatedUser: { id: ownerId }
    });
    assert.deepEqual(bannedAfterUnban.members, []);
    const removedAfterUnban = await listRemovedGroupMembers(pool, {
      groupId, authenticatedUser: { id: ownerId }
    });
    assert.deepEqual(removedAfterUnban.members.map(member => member.eitaaUserId), [ordinaryId, removedId]);

    await pool.query(
      `INSERT INTO groups (id, name, category, visibility, created_by, owner_id)
       VALUES ($1, 'Deputy existing free group', 'factory', 'private', $2, $2)`,
      [deputyOwnedGroupId, deputyId]
    );
    await assert.rejects(
      manageGroupMember(pool, {
        groupId, authenticatedUser: { id: ownerId },
        targetEitaaUserId: deputyId, action: "transfer_owner"
      }),
      error => error instanceof MemberManagementError &&
        error.code === "target_already_owns_free_group"
    );
    const ownershipAfterBlockedTransfer = await pool.query(
      "SELECT owner_id FROM groups WHERE id = $1",
      [groupId]
    );
    assert.equal(ownershipAfterBlockedTransfer.rows[0].owner_id, ownerId);
    await pool.query("DELETE FROM groups WHERE id = $1", [deputyOwnedGroupId]);

    const transfer = await manageGroupMember(pool, {
      groupId, authenticatedUser: { id: ownerId },
      targetEitaaUserId: deputyId, action: "transfer_owner"
    });
    assert.equal(transfer.completed, true);

    const ownership = await pool.query(
      `SELECT g.owner_id, old_owner.role AS old_owner_role,
              new_owner.role AS new_owner_role
       FROM groups g
       JOIN group_memberships old_owner
         ON old_owner.group_id = g.id AND old_owner.eitaa_user_id = $2
       JOIN group_memberships new_owner
         ON new_owner.group_id = g.id AND new_owner.eitaa_user_id = $3
       WHERE g.id = $1`,
      [groupId, ownerId, deputyId]
    );
    assert.deepEqual(ownership.rows[0], {
      owner_id: deputyId,
      old_owner_role: "deputy",
      new_owner_role: "owner"
    });

    assert.equal(await findGroupOwnedByUser(pool, { id: ownerId }), null);
    const currentOwnerGroup = await findGroupOwnedByUser(pool, { id: deputyId });
    assert.equal(currentOwnerGroup.id, groupId);
    await assert.rejects(
      createGroupInDatabase(pool, {
        authenticatedUser: { id: deputyId, firstName: "New Owner" },
        name: "Blocked second free group",
        category: "factory",
        visibility: "private"
      }),
      error => error.code === "group_creation_limit_reached"
    );

    const replacementGroup = await createGroupInDatabase(pool, {
      authenticatedUser: { id: ownerId, firstName: "Former Owner" },
      name: "Former owner new group",
      category: "factory",
      visibility: "private"
    });
    replacementGroupId = replacementGroup.id;
    assert.equal(replacementGroup.createdBy, ownerId);
    assert.equal(replacementGroup.ownerId, ownerId);
    assert.equal((await findGroupOwnedByUser(pool, { id: ownerId })).id, replacementGroupId);

    await assert.rejects(
      manageGroupMember(pool, {
        groupId, authenticatedUser: { id: ownerId },
        targetEitaaUserId: secondDeputyId, action: "transfer_owner"
      }),
      error => error instanceof MemberManagementError &&
        error.code === "owner_only_action"
    );
    await assert.rejects(
      manageGroupMember(pool, {
        groupId, authenticatedUser: { id: ownerId },
        targetEitaaUserId: secondDeputyId, action: "demote_deputy"
      }),
      error => error instanceof MemberManagementError &&
        error.code === "owner_only_action"
    );

    const newOwnerDemotion = await manageGroupMember(pool, {
      groupId, authenticatedUser: { id: deputyId },
      targetEitaaUserId: secondDeputyId, action: "demote_deputy"
    });
    assert.equal(newOwnerDemotion.completed, true);
    const newOwnerPromotion = await manageGroupMember(pool, {
      groupId, authenticatedUser: { id: deputyId },
      targetEitaaUserId: secondDeputyId, action: "promote_deputy"
    });
    assert.equal(newOwnerPromotion.completed, true);
    const secondDeputyAfterRoundTrip = await pool.query(
      "SELECT role, status FROM group_memberships WHERE group_id = $1 AND eitaa_user_id = $2",
      [groupId, secondDeputyId]
    );
    assert.deepEqual(secondDeputyAfterRoundTrip.rows[0], { role: "deputy", status: "active" });

    const events = await pool.query(
      "SELECT event_type FROM group_audit_log WHERE group_id = $1 ORDER BY id",
      [groupId]
    );
    assert.deepEqual(events.rows.map(row => row.event_type), [
      "member_promote_deputy", "member_promote_deputy", "member_demote_deputy",
      "member_ban", "member_unban", "member_transfer_owner",
      "member_demote_deputy", "member_promote_deputy"
    ]);
  } finally {
    if (replacementGroupId) await pool.query("DELETE FROM groups WHERE id = $1", [replacementGroupId]).catch(() => {});
    await pool.query("DELETE FROM groups WHERE id = $1", [deputyOwnedGroupId]).catch(() => {});
    await pool.query("DELETE FROM groups WHERE id = $1", [groupId]).catch(() => {});
    await pool.query(
      "DELETE FROM users WHERE eitaa_user_id = ANY($1::text[])",
      [[ownerId, deputyId, secondDeputyId, ordinaryId, removedId, requesterId]]
    ).catch(() => {});
    await pool.end();
  }
});


test("PostgreSQL integration: hashed, expiring, revocable user sessions", { skip: !enabled }, async () => {
  const pool = await createDatabasePool({
    databaseUrl: process.env.DATABASE_URL,
    sslMode: process.env.DATABASE_SSL || "disable"
  });
  assert.ok(pool, "PostgreSQL pool should be configured");
  const userId = `it-session-${randomUUID()}`;

  try {
    await runMigrations(pool);
    const user = { id: userId, firstName: "Session Integration", username: "session_test" };
    const session = await createSessionInDatabase(pool, user);
    assert.match(session.token, /^[A-Za-z0-9_-]{40,128}$/);
    assert.equal(session.expiresIn, 7 * 24 * 60 * 60);

    const stored = await pool.query(
      "SELECT token_hash, expires_at, revoked_at FROM user_sessions WHERE eitaa_user_id = $1",
      [userId]
    );
    assert.equal(stored.rows.length, 1);
    assert.equal(stored.rows[0].token_hash, hashSessionToken(session.token));
    assert.notEqual(stored.rows[0].token_hash, session.token);
    assert.ok(new Date(stored.rows[0].expires_at).getTime() > Date.now());
    assert.equal(stored.rows[0].revoked_at, null);

    const authenticated = await findSessionUser(pool, session.token);
    assert.deepEqual(
      { id: authenticated.id, firstName: authenticated.firstName, username: authenticated.username },
      user
    );

    assert.equal(await revokeSession(pool, session.token), true);
    assert.equal(await findSessionUser(pool, session.token), null);
    assert.equal(await revokeSession(pool, session.token), false);

    const expiringSession = await createSessionInDatabase(pool, user);
    await pool.query(
      "UPDATE user_sessions SET created_at = NOW() - INTERVAL '2 seconds', expires_at = NOW() - INTERVAL '1 second' WHERE token_hash = $1",
      [hashSessionToken(expiringSession.token)]
    );
    assert.equal(await findSessionUser(pool, expiringSession.token), null);
  } finally {
    await pool.query("DELETE FROM users WHERE eitaa_user_id = $1", [userId]).catch(() => {});
    await pool.end();
  }
});

test("PostgreSQL integration: owner removal invalidates invitations and pending requests", { skip: !enabled }, async () => {
  const pool = await createDatabasePool({
    databaseUrl: process.env.DATABASE_URL,
    sslMode: process.env.DATABASE_SSL || "disable"
  });
  assert.ok(pool, "PostgreSQL pool should be configured");
  const groupId = randomUUID();
  const ownerId = `it-remove-owner-${randomUUID()}`;
  const targetId = `it-remove-target-${randomUUID()}`;
  const inviteId = randomUUID();
  const inviteTokenHash = createHash("sha256").update(randomBytes(32)).digest("hex");

  try {
    await runMigrations(pool);
    await pool.query(
      "INSERT INTO users (eitaa_user_id, first_name) VALUES ($1, 'Removal Owner'), ($2, 'Removal Target')",
      [ownerId, targetId]
    );
    await pool.query(
      `INSERT INTO groups (id, name, category, visibility, created_by, owner_id)
       VALUES ($1, 'Removal integration group', 'factory', 'private', $2, $2)`,
      [groupId, ownerId]
    );
    await pool.query(
      `INSERT INTO group_memberships (group_id, eitaa_user_id, role, status)
       VALUES ($1, $2, 'owner', 'active'), ($1, $3, 'member', 'active')`,
      [groupId, ownerId, targetId]
    );
    await pool.query(
      `INSERT INTO group_invites
       (id, group_id, token_hash, invited_eitaa_user_id, created_by, expires_at)
       VALUES ($1, $2, $3, $4, $5, NOW() + INTERVAL '7 days')`,
      [inviteId, groupId, inviteTokenHash, targetId, ownerId]
    );
    const request = await pool.query(
      "INSERT INTO group_membership_requests (group_id, eitaa_user_id) VALUES ($1, $2) RETURNING id",
      [groupId, targetId]
    );

    const { manageGroupMember } = await import("./member-management-repository.js");
    const removed = await manageGroupMember(pool, {
      groupId,
      authenticatedUser: { id: ownerId },
      targetEitaaUserId: targetId,
      action: "remove"
    });
    assert.deepEqual(removed, {
      groupId, targetEitaaUserId: targetId, action: "remove", completed: true
    });

    const membership = await pool.query(
      "SELECT role, status FROM group_memberships WHERE group_id = $1 AND eitaa_user_id = $2",
      [groupId, targetId]
    );
    assert.deepEqual(membership.rows[0], { role: "member", status: "removed" });

    const activeRoster = await listActiveGroupMembers(pool, {
      groupId, authenticatedUser: { id: ownerId }
    });
    assert.equal(activeRoster.activeMembers, 1);
    assert.equal(activeRoster.members.some(member => member.eitaaUserId === targetId), false);

    const removedRoster = await listRemovedGroupMembers(pool, {
      groupId, authenticatedUser: { id: ownerId }
    });
    assert.deepEqual(removedRoster.members.map(member => member.eitaaUserId), [targetId]);

    const invite = await pool.query(
      "SELECT used_at FROM group_invites WHERE id = $1",
      [inviteId]
    );
    assert.ok(invite.rows[0].used_at, "removal must invalidate unused invitations");

    const requestState = await pool.query(
      "SELECT status, decided_by, decided_at FROM group_membership_requests WHERE id = $1",
      [request.rows[0].id]
    );
    assert.equal(requestState.rows[0].status, "rejected");
    assert.equal(requestState.rows[0].decided_by, ownerId);
    assert.ok(requestState.rows[0].decided_at);

    const audit = await pool.query(
      "SELECT event_type, actor_eitaa_user_id, details FROM group_audit_log WHERE group_id = $1",
      [groupId]
    );
    assert.equal(audit.rows.length, 1);
    assert.equal(audit.rows[0].event_type, "member_remove");
    assert.equal(audit.rows[0].actor_eitaa_user_id, ownerId);
    assert.deepEqual(audit.rows[0].details, { targetEitaaUserId: targetId });
  } finally {
    await pool.query("DELETE FROM groups WHERE id = $1", [groupId]).catch(() => {});
    await pool.query(
      "DELETE FROM users WHERE eitaa_user_id = ANY($1::text[])",
      [[ownerId, targetId]]
    ).catch(() => {});
    await pool.end();
  }
});


test("PostgreSQL integration: account deletion removes owned groups and anonymizes surviving history", { skip: !enabled }, async () => {
  const pool = await createDatabasePool({
    databaseUrl: process.env.DATABASE_URL,
    sslMode: process.env.DATABASE_SSL || "disable"
  });
  assert.ok(pool, "PostgreSQL pool should be configured");
  const accountId = `it-delete-account-${randomUUID()}`;
  const otherId = `it-delete-other-${randomUUID()}`;
  const ownedGroupId = randomUUID();
  const survivingGroupId = randomUUID();
  const targetInviteId = randomUUID();
  const createdInviteId = randomUUID();
  const pendingRequestId = randomUUID();
  const decidedRequestId = randomUUID();
  const ownedAuditDetails = { source: "account-deletion-test" };
  let sessionToken;

  try {
    await runMigrations(pool);
    const session = await createSessionInDatabase(pool, {
      id: accountId, firstName: "Account To Delete", username: "delete_test"
    });
    sessionToken = session.token;
    await pool.query(
      "INSERT INTO users (eitaa_user_id, first_name) VALUES ($1, 'Surviving Owner')",
      [otherId]
    );

    await pool.query(
      `INSERT INTO groups (id, name, category, visibility, created_by, owner_id, status)
       VALUES ($1, 'Owned deletion group', 'factory', 'private', $2, $2, 'suspended'),
              ($3, 'Surviving group', 'factory', 'private', $2, $4, 'active')`,
      [ownedGroupId, accountId, survivingGroupId, otherId]
    );
    await pool.query(
      `INSERT INTO group_memberships (group_id, eitaa_user_id, role, status)
       VALUES ($1, $2, 'owner', 'active'), ($3, $4, 'owner', 'active'),
              ($3, $2, 'member', 'active')`,
      [ownedGroupId, accountId, survivingGroupId, otherId]
    );

    await pool.query(
      `INSERT INTO group_invites
       (id, group_id, token_hash, invited_eitaa_user_id, created_by, expires_at)
       VALUES ($1, $2, $3, $4, $5, NOW() + INTERVAL '1 day'),
              ($6, $2, $7, $5, $4, NOW() + INTERVAL '1 day')`,
      [
        targetInviteId, survivingGroupId, createHash("sha256").update(randomBytes(32)).digest("hex"),
        accountId, otherId, createdInviteId,
        createHash("sha256").update(randomBytes(32)).digest("hex")
      ]
    );

    await pool.query(
      `INSERT INTO group_membership_requests
       (id, group_id, eitaa_user_id, status, decided_at, decided_by)
       VALUES ($1, $2, $3, 'pending', NULL, NULL),
              ($4, $2, $5, 'approved', NOW(), $3)`,
      [pendingRequestId, survivingGroupId, accountId, decidedRequestId, otherId]
    );
    await pool.query(
      `INSERT INTO group_audit_log (group_id, actor_eitaa_user_id, event_type, details)
       VALUES ($1, $2, 'account_deletion_owned_event', $3::jsonb),
              ($4, $2, 'account_deletion_surviving_event', jsonb_build_object('targetEitaaUserId', $5::text)),
              ($4, $6, 'account_deletion_invite_event', jsonb_build_object('invitedEitaaUserId', $5::text)),
              ($4, $6, 'account_deletion_request_event', jsonb_build_object('memberEitaaUserId', $5::text))`,
      [ownedGroupId, accountId, JSON.stringify(ownedAuditDetails), survivingGroupId, accountId, otherId]
    );

    const { deleteAccountAndOwnedGroups } = await import("./account-deletion-repository.js");
    assert.deepEqual(
      await deleteAccountAndOwnedGroups(pool, { id: accountId }),
      { deleted: true }
    );

    const user = await pool.query("SELECT 1 FROM users WHERE eitaa_user_id = $1", [accountId]);
    assert.equal(user.rowCount, 0);
    const sessions = await pool.query("SELECT 1 FROM user_sessions WHERE eitaa_user_id = $1", [accountId]);
    assert.equal(sessions.rowCount, 0);
    const ownedGroup = await pool.query("SELECT 1 FROM groups WHERE id = $1", [ownedGroupId]);
    assert.equal(ownedGroup.rowCount, 0);

    const survivingGroup = await pool.query(
      "SELECT owner_id, created_by FROM groups WHERE id = $1",
      [survivingGroupId]
    );
    assert.deepEqual(survivingGroup.rows[0], { owner_id: otherId, created_by: null });

    const memberships = await pool.query(
      "SELECT eitaa_user_id FROM group_memberships WHERE group_id = $1",
      [survivingGroupId]
    );
    assert.deepEqual(memberships.rows.map(row => row.eitaa_user_id), [otherId]);

    const invites = await pool.query(
      "SELECT id, invited_eitaa_user_id, created_by FROM group_invites WHERE group_id = $1 ORDER BY id",
      [survivingGroupId]
    );
    assert.equal(invites.rowCount, 1);
    assert.deepEqual(invites.rows[0], {
      id: createdInviteId, invited_eitaa_user_id: otherId, created_by: null
    });

    const requests = await pool.query(
      "SELECT id, eitaa_user_id, decided_by FROM group_membership_requests WHERE group_id = $1",
      [survivingGroupId]
    );
    assert.deepEqual(requests.rows, [{
      id: decidedRequestId, eitaa_user_id: otherId, decided_by: null
    }]);

    const audit = await pool.query(
      `SELECT group_id, actor_eitaa_user_id, event_type, details
       FROM group_audit_log
       WHERE event_type IN ('account_deletion_owned_event', 'account_deletion_surviving_event',
                            'account_deletion_invite_event', 'account_deletion_request_event')
       ORDER BY event_type`
    );
    assert.deepEqual(audit.rows, [
      { group_id: survivingGroupId, actor_eitaa_user_id: otherId, event_type: "account_deletion_invite_event", details: {} },
      { group_id: null, actor_eitaa_user_id: null, event_type: "account_deletion_owned_event", details: ownedAuditDetails },
      { group_id: survivingGroupId, actor_eitaa_user_id: otherId, event_type: "account_deletion_request_event", details: {} },
      { group_id: survivingGroupId, actor_eitaa_user_id: null, event_type: "account_deletion_surviving_event", details: {} }
    ]);

    // A later verified Eitaa sign-in creates a fresh account with no deleted data restored.
    const reRegisteredSession = await createSessionInDatabase(pool, {
      id: accountId, firstName: "Re-registered User", username: "new_account"
    });
    assert.equal(reRegisteredSession.isNewUser, true);
    const reRegisteredUser = await pool.query(
      "SELECT first_name, username FROM users WHERE eitaa_user_id = $1",
      [accountId]
    );
    assert.deepEqual(reRegisteredUser.rows, [{
      first_name: "Re-registered User", username: "new_account"
    }]);
    assert.equal(await findSessionUser(pool, reRegisteredSession.token) !== null, true);
    const restoredGroups = await pool.query(
      "SELECT 1 FROM groups WHERE owner_id = $1 OR created_by = $1",
      [accountId]
    );
    assert.equal(restoredGroups.rowCount, 0);
    const restoredMemberships = await pool.query(
      "SELECT 1 FROM group_memberships WHERE eitaa_user_id = $1",
      [accountId]
    );
    assert.equal(restoredMemberships.rowCount, 0);
  } finally {
    await pool.query("DELETE FROM groups WHERE id = ANY($1::uuid[])", [[ownedGroupId, survivingGroupId]]).catch(() => {});
    await pool.query("DELETE FROM users WHERE eitaa_user_id = ANY($1::text[])", [[accountId, otherId]]).catch(() => {});
    await pool.end();
  }
});
