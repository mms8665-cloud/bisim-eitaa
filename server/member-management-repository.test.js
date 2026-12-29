import test from "node:test";
import assert from "node:assert/strict";
import { manageGroupMember, leaveGroup, listBannedGroupMembers, listRemovedGroupMembers, MemberManagementError } from "./member-management-repository.js";

const GROUP_ID = "123e4567-e89b-42d3-a456-426614174000";

function makePool({ ownerId = "owner", actorId = "owner", actorRole = "owner",
  targetId = "member", targetRole = "member", targetStatus = "active",
  deputyCount = 0, groupStatus = "active", groupExpired = false, targetOwnedGroup = false } = {}) {
  const calls = [];
  const client = {
    async query(sql, values = []) {
      const q = sql.replace(/\s+/g, " ").trim();
      calls.push({ sql: q, values });
      if (q.startsWith("SELECT id, owner_id, status, (expires_at <= NOW()) AS expired FROM groups")) {
        return { rows: [{ id: GROUP_ID, owner_id: ownerId, status: groupStatus, expired: groupExpired }] };
      }
      if (q.startsWith("SELECT id FROM groups") && q.includes("owner_id = $1")) {
        return { rows: targetOwnedGroup ? [{ id: "another-owned-group" }] : [] };
      }
      if (q.includes("FROM group_memberships") && q.includes("eitaa_user_id = $2 FOR UPDATE")) {
        return { rows: [{ role: values[1] === actorId ? actorRole : targetRole,
          status: values[1] === actorId ? "active" : targetStatus }] };
      }
      if (q.startsWith("SELECT COUNT(*)::int AS deputy_count")) {
        return { rows: [{ deputy_count: deputyCount }] };
      }
      return { rows: [] };
    },
    release() { calls.push({ sql: "RELEASE", values: [] }); }
  };
  return { calls, connect: async () => client };
}

async function rejectsCode(promise, code) {
  await assert.rejects(promise, error =>
    error instanceof MemberManagementError && error.code === code);
}

test("ordinary member can leave transactionally and access is revoked", async () => {
  const pool = makePool({ ownerId: "owner", actorId: "member", actorRole: "member" });
  const result = await leaveGroup(pool, {
    groupId: GROUP_ID, authenticatedUser: { id: "member" }
  });
  assert.deepEqual(result, { groupId: GROUP_ID, eitaaUserId: "member", left: true });
  assert.ok(pool.calls.some(x => x.sql.startsWith("DELETE FROM group_audio_floors")));
  assert.ok(pool.calls.some(x => x.sql.includes("SET status = 'left', role = 'member'")));
  assert.ok(pool.calls.some(x => x.sql.startsWith("UPDATE group_invites")));
  assert.ok(pool.calls.some(x => x.sql.startsWith("UPDATE group_membership_requests")));
  assert.ok(pool.calls.some(x => x.sql.includes("'member_left'")));
  assert.equal(pool.calls.at(-2).sql, "COMMIT");
});

test("deputy may leave but owner must transfer ownership before leaving", async () => {
  const deputy = makePool({ ownerId: "owner", actorId: "deputy", actorRole: "deputy" });
  assert.equal((await leaveGroup(deputy, {
    groupId: GROUP_ID, authenticatedUser: { id: "deputy" }
  })).left, true);

  const owner = makePool({ ownerId: "owner", actorId: "owner", actorRole: "owner" });
  await rejectsCode(leaveGroup(owner, {
    groupId: GROUP_ID, authenticatedUser: { id: "owner" }
  }), "owner_must_transfer_first");
  assert.ok(owner.calls.some(x => x.sql === "ROLLBACK"));
  assert.ok(!owner.calls.some(x => x.sql === "COMMIT"));
});

test("owner can remove an ordinary active member transactionally and revoke their pending access", async () => {
  const pool = makePool();
  const result = await manageGroupMember(pool, {
    groupId: GROUP_ID, authenticatedUser: { id: "owner" },
    targetEitaaUserId: "member", action: "remove"
  });
  assert.equal(result.completed, true);
  assert.equal(pool.calls[0].sql, "BEGIN");
  assert.ok(pool.calls.some(x => x.sql.startsWith("DELETE FROM group_audio_floors")));
  assert.ok(pool.calls.some(x => x.sql.includes("SET status = $3, role = 'member'")));
  assert.ok(pool.calls.some(x => x.sql.startsWith("UPDATE group_invites")));
  assert.ok(pool.calls.some(x => x.sql.startsWith("UPDATE group_membership_requests")));
  assert.ok(pool.calls.some(x => x.sql.startsWith("INSERT INTO group_audit_log") && x.values[2] === "member_remove"));
  assert.equal(pool.calls.at(-2).sql, "COMMIT");
  assert.equal(pool.calls.at(-1).sql, "RELEASE");
});

test("a deputy can ban an ordinary member but cannot manage another deputy", async () => {
  const allowed = makePool({ ownerId: "owner", actorId: "deputy", actorRole: "deputy" });
  const result = await manageGroupMember(allowed, {
    groupId: GROUP_ID, authenticatedUser: { id: "deputy" },
    targetEitaaUserId: "member", action: "ban"
  });
  assert.equal(result.action, "ban");

  const denied = makePool({ ownerId: "owner", actorId: "deputy", actorRole: "deputy",
    targetRole: "deputy" });
  await rejectsCode(manageGroupMember(denied, {
    groupId: GROUP_ID, authenticatedUser: { id: "deputy" },
    targetEitaaUserId: "other-deputy", action: "remove"
  }), "deputy_cannot_manage_manager");
  assert.ok(denied.calls.some(x => x.sql === "ROLLBACK"));
});

test("deputies cannot remove or ban the owner", async () => {
  const pool = makePool({ ownerId: "owner", actorId: "deputy", actorRole: "deputy",
    targetId: "owner", targetRole: "owner" });
  await rejectsCode(manageGroupMember(pool, {
    groupId: GROUP_ID, authenticatedUser: { id: "deputy" },
    targetEitaaUserId: "owner", action: "ban"
  }), "cannot_manage_group_owner");
});

test("only owner can unban and target must currently be banned", async () => {
  const deputy = makePool({ actorId: "deputy", actorRole: "deputy",
    targetRole: "member", targetStatus: "banned" });
  await rejectsCode(manageGroupMember(deputy, {
    groupId: GROUP_ID, authenticatedUser: { id: "deputy" },
    targetEitaaUserId: "member", action: "unban"
  }), "owner_only_action");

  const owner = makePool({ targetRole: "member", targetStatus: "banned" });
  const result = await manageGroupMember(owner, {
    groupId: GROUP_ID, authenticatedUser: { id: "owner" },
    targetEitaaUserId: "member", action: "unban"
  });
  assert.equal(result.completed, true);
  assert.ok(owner.calls.some(x => x.sql.includes("SET status = 'removed'")));
});

test("only owner can assign deputies and the four-deputy limit is enforced", async () => {
  const deputy = makePool({ actorId: "deputy", actorRole: "deputy" });
  await rejectsCode(manageGroupMember(deputy, {
    groupId: GROUP_ID, authenticatedUser: { id: "deputy" },
    targetEitaaUserId: "member", action: "promote_deputy"
  }), "owner_only_action");

  const full = makePool({ deputyCount: 4 });
  await rejectsCode(manageGroupMember(full, {
    groupId: GROUP_ID, authenticatedUser: { id: "owner" },
    targetEitaaUserId: "member", action: "promote_deputy"
  }), "deputy_limit_reached");
});

test("owner transfer is restricted to an active deputy and updates both roles and group owner", async () => {
  const pool = makePool({ targetRole: "deputy" });
  const result = await manageGroupMember(pool, {
    groupId: GROUP_ID, authenticatedUser: { id: "owner" },
    targetEitaaUserId: "member", action: "transfer_owner"
  });
  assert.equal(result.completed, true);
  assert.ok(pool.calls.some(x => x.sql.includes("SET owner_id = $2")));
  const reminderTransfer = pool.calls.find(x => x.sql.includes("UPDATE user_notifications"));
  assert.ok(reminderTransfer);
  assert.match(reminderTransfer.sql, /recipient_eitaa_user_id = \$2, read_at = NULL/);
  assert.deepEqual(reminderTransfer.values, [GROUP_ID, "member"]);
  assert.equal(pool.calls.filter(x => x.sql.includes("SET role =")).length, 2);
});

test("ownership transfer is rejected when the target already owns a non-deleted free group", async () => {
  const pool = makePool({ targetRole: "deputy", targetOwnedGroup: true });
  await rejectsCode(manageGroupMember(pool, {
    groupId: GROUP_ID, authenticatedUser: { id: "owner" },
    targetEitaaUserId: "member", action: "transfer_owner"
  }), "target_already_owns_free_group");

  const ownershipCheck = pool.calls.find(x => x.sql.startsWith("SELECT id FROM groups"));
  assert.ok(ownershipCheck);
  assert.match(ownershipCheck.sql, /owner_id = \$1 AND status <> 'deleted' AND id <> \$2/);
  assert.deepEqual(ownershipCheck.values, ["member", GROUP_ID]);
  assert.ok(pool.calls.some(x => x.sql === "ROLLBACK"));
  assert.equal(pool.calls.some(x => x.sql.startsWith("UPDATE groups SET owner_id")), false);
  assert.equal(pool.calls.some(x => x.sql === "COMMIT"), false);
});

test("invalid IDs, self-management, and unsupported actions are rejected before database access", async () => {
  let connected = false;
  const pool = { connect: async () => { connected = true; throw new Error("unexpected"); } };
  await rejectsCode(manageGroupMember(pool, {
    groupId: "bad", authenticatedUser: { id: "owner" },
    targetEitaaUserId: "member", action: "remove"
  }), "invalid_group_id");
  await rejectsCode(manageGroupMember(pool, {
    groupId: GROUP_ID, authenticatedUser: { id: "owner" },
    targetEitaaUserId: "owner", action: "remove"
  }), "cannot_manage_self");
  await rejectsCode(manageGroupMember(pool, {
    groupId: GROUP_ID, authenticatedUser: { id: "owner" },
    targetEitaaUserId: "member", action: "hack"
  }), "invalid_member_action");
  assert.equal(connected, false);
});

test("inactive group and inactive actor cannot manage members", async () => {
  const inactive = makePool({ groupStatus: "deleted" });
  await rejectsCode(manageGroupMember(inactive, {
    groupId: GROUP_ID, authenticatedUser: { id: "owner" },
    targetEitaaUserId: "member", action: "remove"
  }), "group_not_active");
});

test("banned roster returns only banned accounts and requires the active owner", async () => {
  let captured;
  const pool = {
    async query(sql, values) {
      captured = { sql, values };
      return { rows: [{
        group_exists: true, allowed: true,
        eitaa_user_id: "blocked-user", first_name: "کاربر",
        username: "blocked", updated_at: "2026-12-18T07:00:00.000Z"
      }] };
    }
  };
  const result = await listBannedGroupMembers(pool, {
    groupId: GROUP_ID, authenticatedUser: { id: "owner" }
  });
  assert.deepEqual(captured.values, [GROUP_ID, "owner", 51, 0]);
  assert.match(captured.sql, /g\.owner_id = \$2/);
  assert.match(captured.sql, /actor\.role = 'owner'/);
  assert.match(captured.sql, /actor\.status = 'active'/);
  assert.match(captured.sql, /g\.status = 'active'/);
  assert.match(captured.sql, /gm\.status = 'banned'/);
  assert.ok(captured.sql.includes("LIMIT $3 OFFSET $4"));
  assert.equal(result.nextOffset, null);
  assert.deepEqual(result.members[0], {
    eitaaUserId: "blocked-user", firstName: "کاربر",
    username: "blocked", bannedAt: "2026-12-18T07:00:00.000Z"
  });
});

test("banned roster denies deputies and distinguishes missing groups", async () => {
  const deniedPool = { query: async () => ({ rows: [{ group_exists: true, allowed: false, eitaa_user_id: null }] }) };
  await rejectsCode(listBannedGroupMembers(deniedPool, {
    groupId: GROUP_ID, authenticatedUser: { id: "deputy" }
  }), "banned_members_permission_denied");
  const missingPool = { query: async () => ({ rows: [{ group_exists: false, allowed: false, eitaa_user_id: null }] }) };
  await rejectsCode(listBannedGroupMembers(missingPool, {
    groupId: GROUP_ID, authenticatedUser: { id: "owner" }
  }), "group_not_found");
});

test("removed roster is visible only to active owners and deputies and excludes banned accounts", async () => {
  let captured;
  const pool = {
    async query(sql, values) {
      captured = { sql, values };
      return { rows: [{
        group_exists: true, allowed: true,
        eitaa_user_id: "removed-user", first_name: "کاربر خارج‌شده",
        username: "former_member", updated_at: "2026-12-18T07:00:00.000Z"
      }] };
    }
  };
  const result = await listRemovedGroupMembers(pool, {
    groupId: GROUP_ID, authenticatedUser: { id: "deputy" }
  });
  assert.deepEqual(captured.values, [GROUP_ID, "deputy", 51, 0]);
  assert.match(captured.sql, /actor\.role IN \('owner', 'deputy'\)/);
  assert.match(captured.sql, /actor\.status = 'active'/);
  assert.match(captured.sql, /g\.status = 'active'/);
  assert.match(captured.sql, /gm\.status = 'removed'/);
  assert.ok(captured.sql.includes("LIMIT $3 OFFSET $4"));
  assert.equal(result.nextOffset, null);
  assert.deepEqual(result.members[0], {
    eitaaUserId: "removed-user", firstName: "کاربر خارج‌شده",
    username: "former_member", removedAt: "2026-12-18T07:00:00.000Z"
  });
});

test("removed roster rejects ordinary members and returns an empty list for authorized owners", async () => {
  const deniedPool = { query: async () => ({ rows: [{ group_exists: true, allowed: false, eitaa_user_id: null }] }) };
  await rejectsCode(listRemovedGroupMembers(deniedPool, {
    groupId: GROUP_ID, authenticatedUser: { id: "ordinary" }
  }), "removed_members_permission_denied");
  const emptyPool = { query: async () => ({ rows: [{ group_exists: true, allowed: true, eitaa_user_id: null }] }) };
  const result = await listRemovedGroupMembers(emptyPool, {
    groupId: GROUP_ID, authenticatedUser: { id: "owner" }
  });
  assert.deepEqual(result, { groupId: GROUP_ID, members: [], nextOffset: null });
});

test("banned roster rejects malformed group identifiers before querying", async () => {
  let queried = false;
  const pool = { query: async () => { queried = true; return { rows: [] }; } };
  await rejectsCode(listBannedGroupMembers(pool, {
    groupId: "not-a-uuid", authenticatedUser: { id: "owner" }
  }), "invalid_group_id");
  assert.equal(queried, false);
});


test("removed and banned member lists return at most 50 records and a next offset", async () => {
  const rows = Array.from({ length: 51 }, (_, index) => ({
    group_exists: true, allowed: true, eitaa_user_id: "member-" + index,
    first_name: "Member " + index, username: null, updated_at: "2026-12-18T07:00:00.000Z"
  }));
  for (const [list, actorId] of [[listRemovedGroupMembers, "deputy"], [listBannedGroupMembers, "owner"]]) {
    let values;
    const pool = { query: async (_sql, args) => {
      values = args;
      return { rows: args[3] === 0 ? rows : rows.slice(0, 1) };
    } };
    const firstPage = await list(pool, { groupId: GROUP_ID, authenticatedUser: { id: actorId } });
    assert.equal(firstPage.members.length, 50);
    assert.equal(firstPage.nextOffset, 50);
    assert.deepEqual(values, [GROUP_ID, actorId, 51, 0]);
    const secondPage = await list(pool, {
      groupId: GROUP_ID, authenticatedUser: { id: actorId }, offset: 50
    });
    assert.equal(secondPage.members.length, 1);
    assert.equal(secondPage.nextOffset, null);
    assert.deepEqual(values, [GROUP_ID, actorId, 51, 50]);
  }
});

test("member-list pagination rejects negative, fractional, and excessive offsets before querying", async () => {
  for (const list of [listRemovedGroupMembers, listBannedGroupMembers]) {
    let queried = false;
    const pool = { query: async () => { queried = true; return { rows: [] }; } };
    for (const offset of [-1, 1.5, 100001, Number.NaN]) {
      await rejectsCode(list(pool, { groupId: GROUP_ID, authenticatedUser: { id: "owner" }, offset }),
        "invalid_member_list_pagination");
    }
    assert.equal(queried, false);
  }
});


test("expired group blocks member management and leaving before the cleanup worker runs", async () => {
  const expiredManage = makePool({ groupExpired: true });
  await rejectsCode(manageGroupMember(expiredManage, {
    groupId: GROUP_ID, authenticatedUser: { id: "owner" },
    targetEitaaUserId: "member", action: "remove"
  }), "group_expired");
  assert.ok(expiredManage.calls.some(call => call.sql === "ROLLBACK"));
  assert.equal(expiredManage.calls.some(call => call.sql.includes("UPDATE group_memberships")), false);

  const expiredLeave = makePool({ ownerId: "owner", actorId: "member",
    actorRole: "member", groupExpired: true });
  await rejectsCode(leaveGroup(expiredLeave, {
    groupId: GROUP_ID, authenticatedUser: { id: "member" }
  }), "group_expired");
  assert.ok(expiredLeave.calls.some(call => call.sql === "ROLLBACK"));
  assert.equal(expiredLeave.calls.some(call => call.sql.includes("SET status = 'left'")), false);
});


test("expired groups do not expose banned or removed member rosters", async () => {
  const expiredPool = {
    query: async () => ({ rows: [{
      group_exists: false, group_expired: true, allowed: false, eitaa_user_id: null
    }] })
  };
  await rejectsCode(listBannedGroupMembers(expiredPool, {
    groupId: GROUP_ID, authenticatedUser: { id: "owner" }
  }), "group_expired");
  await rejectsCode(listRemovedGroupMembers(expiredPool, {
    groupId: GROUP_ID, authenticatedUser: { id: "owner" }
  }), "group_expired");
});
