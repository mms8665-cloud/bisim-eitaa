import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import {
  acceptGroupInvite,
  createGroupInvite,
  GroupInviteError
} from "./invites-repository.js";

const GROUP_ID = "123e4567-e89b-42d3-a456-426614174000";
const TOKEN = "A".repeat(43);
const TOKEN_HASH = crypto.createHash("sha256").update(TOKEN).digest("hex");
const OWNER = { id: "owner-eitaa-id" };
const TARGET = { id: "target-eitaa-id" };

function createInvitePool(options = {}) {
  const calls = [];
  const client = {
    async query(sql, values = []) {
      const normalized = sql.replace(/\s+/g, " ").trim();
      calls.push({ sql: normalized, values });
      if (normalized.startsWith("SELECT id, status, (expires_at <= NOW()) AS expired FROM groups")) {
        return { rows: options.group === null ? [] : [options.group || { id: GROUP_ID, status: "active" }] };
      }
      if (normalized.startsWith("SELECT role, status FROM group_memberships")) {
        return { rows: [options.actorMembership || { role: "owner", status: "active" }] };
      }
      if (normalized.startsWith("SELECT status FROM group_memberships")) {
        return { rows: options.targetMembership ? [options.targetMembership] : [] };
      }
      if (normalized.startsWith("INSERT INTO group_invites")) {
        return { rows: [{ id: "invite-id", expires_at: "2026-12-25T00:00:00.000Z" }] };
      }
      return { rows: [] };
    },
    release() { calls.push({ sql: "RELEASE", values: [] }); }
  };
  return { calls, connect: async () => client };
}

function acceptInvitePool(options = {}) {
  const calls = [];
  const group = options.group || {
    id: GROUP_ID,
    name: "گروه آزمایشی",
    status: "active",
    max_members: 20
  };
  const invite = options.invite || {
    id: "invite-id",
    group_id: GROUP_ID,
    invited_eitaa_user_id: TARGET.id,
    expires_at: "2026-12-25T00:00:00.000Z",
    used_at: null
  };
  const client = {
    async query(sql, values = []) {
      const normalized = sql.replace(/\s+/g, " ").trim();
      calls.push({ sql: normalized, values });
      if (normalized.startsWith("SELECT id, name, status, max_members, (expires_at <= NOW()) AS expired FROM groups")) {
        return { rows: options.group === null ? [] : [group] };
      }
      if (normalized.startsWith("SELECT id, group_id, invited_eitaa_user_id")) {
        return { rows: options.invite === null ? [] : [invite] };
      }
      if (normalized.startsWith("SELECT status FROM group_memberships")) {
        return { rows: options.membership ? [options.membership] : [] };
      }
      if (normalized.startsWith("SELECT COUNT(*)::int AS active_count")) {
        return { rows: [{ active_count: options.activeCount ?? 1 }] };
      }
      return { rows: [] };
    },
    release() { calls.push({ sql: "RELEASE", values: [] }); }
  };
  return {
    calls,
    query: async (sql, values) => {
      calls.push({ sql: sql.replace(/\s+/g, " ").trim(), values });
      return { rows: options.lookupMissing ? [] : [{ group_id: GROUP_ID }] };
    },
    connect: async () => client
  };
}

test("creates a seven-day invitation bound to the exact target account and stores only a hash", async () => {
  const pool = createInvitePool();
  const invite = await createGroupInvite(pool, {
    groupId: GROUP_ID,
    authenticatedUser: OWNER,
    invitedEitaaUserId: TARGET.id
  }, { tokenFactory: () => TOKEN });

  assert.equal(invite.token, TOKEN);
  assert.equal(invite.invitedEitaaUserId, TARGET.id);
  const insert = pool.calls.find((call) => call.sql.startsWith("INSERT INTO group_invites"));
  assert.ok(insert);
  assert.equal(insert.values[2], TOKEN_HASH);
  assert.equal(insert.values.includes(TOKEN), false);
  assert.ok(pool.calls.some((call) => call.sql.startsWith("DELETE FROM group_invites")));
  assert.equal(pool.calls.some((call) => call.sql.startsWith("INSERT INTO users")), false);
  assert.ok(pool.calls.some((call) => call.sql === "COMMIT"));
  assert.equal(pool.calls.at(-1).sql, "RELEASE");
});

test("only an active owner or deputy may create an invitation", async () => {
  const pool = createInvitePool({ actorMembership: { role: "member", status: "active" } });
  await assert.rejects(
    createGroupInvite(pool, {
      groupId: GROUP_ID,
      authenticatedUser: OWNER,
      invitedEitaaUserId: TARGET.id
    }, { tokenFactory: () => TOKEN }),
    (error) => error instanceof GroupInviteError && error.code === "invite_permission_denied"
  );
  assert.ok(pool.calls.some((call) => call.sql === "ROLLBACK"));
});

test("banned users cannot be invited back into a group", async () => {
  const pool = createInvitePool({ targetMembership: { status: "banned" } });
  await assert.rejects(
    createGroupInvite(pool, {
      groupId: GROUP_ID,
      authenticatedUser: OWNER,
      invitedEitaaUserId: TARGET.id
    }, { tokenFactory: () => TOKEN }),
    (error) => error instanceof GroupInviteError && error.code === "member_banned"
  );
});

test("invalid group and target IDs are rejected before database access", async () => {
  let connected = false;
  const pool = { connect: async () => { connected = true; throw new Error("unexpected"); } };
  await assert.rejects(
    createGroupInvite(pool, {
      groupId: "not-a-uuid",
      authenticatedUser: OWNER,
      invitedEitaaUserId: TARGET.id
    }, { tokenFactory: () => TOKEN }),
    (error) => error instanceof GroupInviteError && error.code === "invalid_group_id"
  );
  await assert.rejects(
    createGroupInvite(pool, {
      groupId: GROUP_ID,
      authenticatedUser: OWNER,
      invitedEitaaUserId: OWNER.id
    }, { tokenFactory: () => TOKEN }),
    (error) => error instanceof GroupInviteError && error.code === "cannot_invite_self"
  );
  assert.equal(connected, false);
});

test("accepts a valid invitation only for the target account and records the join", async () => {
  const pool = acceptInvitePool();
  const result = await acceptGroupInvite(pool, { authenticatedUser: TARGET, token: TOKEN }, {
    nowMs: Date.parse("2026-12-18T00:00:00.000Z")
  });

  assert.deepEqual(result, {
    groupId: GROUP_ID,
    groupName: "گروه آزمایشی",
    role: "member",
    joined: true
  });
  assert.ok(pool.calls.some((call) => call.sql.startsWith("INSERT INTO group_memberships")));
  assert.ok(pool.calls.some((call) => call.sql.startsWith("UPDATE group_invites SET used_at")));
  assert.ok(pool.calls.some((call) =>
    call.sql.startsWith("UPDATE group_membership_requests") &&
    call.values[0] === GROUP_ID &&
    call.values[1] === TARGET.id &&
    call.values[2] === TARGET.id
  ));
  assert.ok(pool.calls.some((call) => call.sql.includes("'invite_accepted'")));
  assert.ok(pool.calls.some((call) => call.sql === "COMMIT"));
  assert.equal(pool.calls.at(-1).sql, "RELEASE");
});

test("a removed account can rejoin through a fresh account-bound invitation", async () => {
  const pool = acceptInvitePool({ membership: { status: "removed" } });
  const result = await acceptGroupInvite(pool, { authenticatedUser: TARGET, token: TOKEN }, {
    nowMs: Date.parse("2026-12-18T00:00:00.000Z")
  });
  assert.equal(result.joined, true);
  const reactivation = pool.calls.find(call =>
    call.sql.startsWith("INSERT INTO group_memberships"));
  assert.ok(reactivation);
  assert.ok(pool.calls.some(call => call.sql.startsWith("DELETE FROM group_audio_floors")));
  assert.match(reactivation.sql, /ON CONFLICT \(group_id, eitaa_user_id\) DO UPDATE/);
  assert.match(reactivation.sql, /WHERE group_memberships\.status IN \('left', 'removed'\)/);
  assert.ok(pool.calls.some(call => call.sql.startsWith("UPDATE group_invites SET used_at")));
});

test("a forwarded invitation is rejected for a different Eitaa account", async () => {
  const pool = acceptInvitePool();
  await assert.rejects(
    acceptGroupInvite(pool, {
      authenticatedUser: { id: "another-eitaa-account" },
      token: TOKEN
    }, { nowMs: Date.parse("2026-12-18T00:00:00.000Z") }),
    (error) => error instanceof GroupInviteError && error.code === "invite_wrong_account"
  );
  assert.ok(pool.calls.some((call) => call.sql === "ROLLBACK"));
  assert.equal(pool.calls.some((call) => call.sql.startsWith("UPDATE group_invites SET used_at")), false);
});

test("expired and already-used invitations are rejected", async () => {
  const expiredPool = acceptInvitePool({
    invite: { id: "invite-id", group_id: GROUP_ID, invited_eitaa_user_id: TARGET.id,
      expires_at: "2026-12-17T00:00:00.000Z", used_at: null }
  });
  await assert.rejects(
    acceptGroupInvite(expiredPool, { authenticatedUser: TARGET, token: TOKEN }, {
      nowMs: Date.parse("2026-12-18T00:00:00.000Z")
    }),
    (error) => error instanceof GroupInviteError && error.code === "invite_expired"
  );

  const usedPool = acceptInvitePool({
    invite: { id: "invite-id", group_id: GROUP_ID, invited_eitaa_user_id: TARGET.id,
      expires_at: "2026-12-25T00:00:00.000Z", used_at: "2026-12-18T00:00:00.000Z" }
  });
  await assert.rejects(
    acceptGroupInvite(usedPool, { authenticatedUser: TARGET, token: TOKEN }, {
      nowMs: Date.parse("2026-12-18T00:00:00.000Z")
    }),
    (error) => error instanceof GroupInviteError && error.code === "invite_already_used"
  );
});

test("banned accounts and full groups cannot accept an invitation", async () => {
  const bannedPool = acceptInvitePool({ membership: { status: "banned" } });
  await assert.rejects(
    acceptGroupInvite(bannedPool, { authenticatedUser: TARGET, token: TOKEN }, {
      nowMs: Date.parse("2026-12-18T00:00:00.000Z")
    }),
    (error) => error instanceof GroupInviteError && error.code === "member_banned"
  );

  const fullPool = acceptInvitePool({ activeCount: 20 });
  await assert.rejects(
    acceptGroupInvite(fullPool, { authenticatedUser: TARGET, token: TOKEN }, {
      nowMs: Date.parse("2026-12-18T00:00:00.000Z")
    }),
    (error) => error instanceof GroupInviteError && error.code === "group_full"
  );
});

test("unknown invitations and malformed tokens are rejected", async () => {
  const missingPool = acceptInvitePool({ lookupMissing: true });
  await assert.rejects(
    acceptGroupInvite(missingPool, { authenticatedUser: TARGET, token: TOKEN }),
    (error) => error instanceof GroupInviteError && error.code === "invite_not_found"
  );

  await assert.rejects(
    acceptGroupInvite(acceptInvitePool(), { authenticatedUser: TARGET, token: "short" }),
    (error) => error instanceof GroupInviteError && error.code === "invalid_invite_token"
  );
});


test("expired groups reject invitation creation and acceptance before cleanup runs", async () => {
  const createPool = createInvitePool({ group: { id: GROUP_ID, status: "active", expired: true } });
  await assert.rejects(createGroupInvite(createPool, {
    groupId: GROUP_ID, authenticatedUser: OWNER, invitedEitaaUserId: TARGET.id
  }, { tokenFactory: () => TOKEN }),
  error => error instanceof GroupInviteError && error.code === "group_expired");

  const acceptPool = acceptInvitePool({ group: {
    id: GROUP_ID, name: "گروه آزمایشی", status: "active", max_members: 20, expired: true
  } });
  await assert.rejects(acceptGroupInvite(acceptPool, {
    authenticatedUser: TARGET, token: TOKEN
  }), error => error instanceof GroupInviteError && error.code === "group_expired");
});
