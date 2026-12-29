import test from "node:test";
import assert from "node:assert/strict";
import {
  createMembershipRequest,
  decideMembershipRequest,
  listPendingMembershipRequests,
  MembershipRequestError
} from "./membership-requests-repository.js";

const GROUP_ID = "123e4567-e89b-42d3-a456-426614174000";
const REQUEST_ID = "223e4567-e89b-42d3-a456-426614174000";
const MEMBER = { id: "requesting-eitaa-user" };
const OWNER = { id: "owner-eitaa-user" };

function makePool(options = {}) {
  const calls = [];
  const client = {
    async query(sql, values = []) {
      const normalized = sql.replace(/\s+/g, " ").trim();
      calls.push({ sql: normalized, values });

      if (normalized.startsWith("SELECT id, name, status, visibility, max_members, (expires_at <= NOW()) AS expired FROM groups")) {
        return { rows: options.group === null ? [] : [options.group || {
          id: GROUP_ID,
          name: "گروه آزمایشی",
          status: "active",
          visibility: "approval",
          max_members: 20
        }] };
      }
      if (normalized.startsWith("SELECT role, status FROM group_memberships")) {
        return { rows: options.manager === null ? [] : [options.manager || { role: "owner", status: "active" }] };
      }
      if (normalized.startsWith("SELECT status FROM group_memberships")) {
        return { rows: options.member ? [options.member] : [] };
      }
      if (normalized.startsWith("SELECT id, status, requested_at FROM group_membership_requests")) {
        return { rows: options.pending ? [options.pending] : [] };
      }
      if (normalized.startsWith("INSERT INTO group_membership_requests")) {
        return { rows: [{ id: REQUEST_ID, status: "pending", requested_at: "2026-12-18T00:00:00.000Z" }] };
      }
      if (normalized.startsWith("SELECT r.id, r.eitaa_user_id")) {
        return { rows: options.requests ?? [{
          id: REQUEST_ID,
          eitaa_user_id: MEMBER.id,
          first_name: "کاربر آزمایشی",
          username: "test_user",
          requested_at: "2026-12-18T00:00:00.000Z"
        }] };
      }
      if (normalized.startsWith("SELECT id, eitaa_user_id, status FROM group_membership_requests")) {
        return { rows: options.request === null ? [] : [options.request || {
          id: REQUEST_ID,
          eitaa_user_id: MEMBER.id,
          status: "pending"
        }] };
      }
      if (normalized.startsWith("SELECT COUNT(*)::int AS active_count")) {
        return { rows: [{ active_count: options.activeCount ?? 1 }] };
      }
      return { rows: [] };
    },
    release() { calls.push({ sql: "RELEASE", values: [] }); }
  };
  return { calls, connect: async () => client };
}

test("creates a pending request for approval-based groups", async () => {
  const pool = makePool();
  const result = await createMembershipRequest(pool, {
    groupId: GROUP_ID,
    authenticatedUser: MEMBER
  });
  assert.deepEqual(result, {
    id: REQUEST_ID,
    groupId: GROUP_ID,
    status: "pending",
    requestedAt: "2026-12-18T00:00:00.000Z",
    alreadyPending: false
  });
  assert.ok(pool.calls.some((call) => call.sql.startsWith("INSERT INTO group_membership_requests")));
  assert.ok(pool.calls.some((call) => call.sql.includes("'membership_request_created'")));
  assert.ok(pool.calls.some((call) => call.sql === "COMMIT"));
});

test("public groups also accept approval requests", async () => {
  const pool = makePool({ group: {
    id: GROUP_ID, name: "گروه عمومی", status: "active",
    visibility: "public", max_members: 20
  } });
  const result = await createMembershipRequest(pool, { groupId: GROUP_ID, authenticatedUser: MEMBER });
  assert.equal(result.status, "pending");
});

test("private groups do not accept membership requests", async () => {
  const pool = makePool({ group: {
    id: GROUP_ID, name: "گروه خصوصی", status: "active",
    visibility: "private", max_members: 20
  } });
  await assert.rejects(
    createMembershipRequest(pool, { groupId: GROUP_ID, authenticatedUser: MEMBER }),
    (error) => error instanceof MembershipRequestError &&
      error.code === "group_not_open_for_requests"
  );
  assert.ok(pool.calls.some((call) => call.sql === "ROLLBACK"));
});

test("repeated requests return the existing pending request without inserting another", async () => {
  const pool = makePool({ pending: {
    id: REQUEST_ID, status: "pending", requested_at: "2026-12-18T00:00:00.000Z"
  } });
  const result = await createMembershipRequest(pool, { groupId: GROUP_ID, authenticatedUser: MEMBER });
  assert.equal(result.alreadyPending, true);
  assert.equal(pool.calls.some((call) => call.sql.startsWith("INSERT INTO group_membership_requests")), false);
});

test("a removed account may request to rejoin an approval or public group", async () => {
  const pool = makePool({ member: { status: "removed" } });
  const result = await createMembershipRequest(pool, {
    groupId: GROUP_ID,
    authenticatedUser: MEMBER
  });
  assert.equal(result.status, "pending");
  assert.equal(result.alreadyPending, false);
  assert.ok(pool.calls.some(call =>
    call.sql.startsWith("INSERT INTO group_membership_requests")
  ));
  assert.ok(pool.calls.some(call =>
    call.sql.includes("'membership_request_created'")
  ));
});

test("banned and already-active users cannot submit a membership request", async () => {
  const banned = makePool({ member: { status: "banned" } });
  await assert.rejects(
    createMembershipRequest(banned, { groupId: GROUP_ID, authenticatedUser: MEMBER }),
    (error) => error instanceof MembershipRequestError && error.code === "member_banned"
  );

  const active = makePool({ member: { status: "active" } });
  await assert.rejects(
    createMembershipRequest(active, { groupId: GROUP_ID, authenticatedUser: MEMBER }),
    (error) => error instanceof MembershipRequestError && error.code === "already_member"
  );
});

test("only an active owner or deputy may list pending requests", async () => {
  const pool = makePool();
  const rows = await listPendingMembershipRequests(pool, {
    groupId: GROUP_ID,
    authenticatedUser: OWNER
  });
  assert.deepEqual(rows, {
    requests: [{
      id: REQUEST_ID,
      eitaaUserId: MEMBER.id,
      firstName: "کاربر آزمایشی",
      username: "test_user",
      requestedAt: "2026-12-18T00:00:00.000Z"
    }],
    nextOffset: null
  });
  const listQuery = pool.calls.find(call => call.sql.startsWith("SELECT r.id, r.eitaa_user_id"));
  assert.match(listQuery.sql, /ORDER BY r\.requested_at ASC, r\.id ASC LIMIT \$2 OFFSET \$3/);
  assert.deepEqual(listQuery.values, [GROUP_ID, 51, 0]);

  const empty = makePool({ requests: [] });
  assert.deepEqual(await listPendingMembershipRequests(empty, {
    groupId: GROUP_ID, authenticatedUser: OWNER
  }), { requests: [], nextOffset: null });

  const pageRows = Array.from({ length: 51 }, (_, index) => ({
    id: `request-${index}`, eitaa_user_id: `user-${index}`,
    first_name: "کاربر", username: null, requested_at: "2026-12-18T00:00:00.000Z"
  }));
  const firstPage = makePool({ requests: pageRows });
  const page = await listPendingMembershipRequests(firstPage, {
    groupId: GROUP_ID, authenticatedUser: OWNER, offset: 50
  });
  assert.equal(page.requests.length, 50);
  assert.equal(page.nextOffset, 100);
  const pageQuery = firstPage.calls.find(call => call.sql.startsWith("SELECT r.id, r.eitaa_user_id"));
  assert.deepEqual(pageQuery.values, [GROUP_ID, 51, 50]);

  const lastPage = makePool({ requests: [pageRows[50]] });
  const last = await listPendingMembershipRequests(lastPage, {
    groupId: GROUP_ID, authenticatedUser: OWNER, offset: 50
  });
  assert.equal(last.requests.length, 1);
  assert.equal(last.nextOffset, null);

  await assert.rejects(
    listPendingMembershipRequests(makePool(), {
      groupId: GROUP_ID, authenticatedUser: OWNER, offset: 100001
    }),
    error => error instanceof MembershipRequestError &&
      error.code === "invalid_membership_request_pagination"
  );

  const denied = makePool({ manager: { role: "member", status: "active" } });
  await assert.rejects(
    listPendingMembershipRequests(denied, { groupId: GROUP_ID, authenticatedUser: MEMBER }),
    (error) => error instanceof MembershipRequestError && error.code === "request_permission_denied"
  );
});

test("owner approval adds the requester as a normal group member", async () => {
  const pool = makePool();
  const result = await decideMembershipRequest(pool, {
    groupId: GROUP_ID,
    requestId: REQUEST_ID,
    decision: "approve",
    authenticatedUser: OWNER
  });
  assert.deepEqual(result, {
    requestId: REQUEST_ID,
    groupId: GROUP_ID,
    eitaaUserId: MEMBER.id,
    status: "approved",
    memberAdded: true
  });
  assert.ok(pool.calls.some((call) => call.sql.startsWith("DELETE FROM group_audio_floors")));
  assert.ok(pool.calls.some((call) => call.sql.startsWith("INSERT INTO group_memberships")));
  assert.ok(pool.calls.some((call) => call.sql.startsWith("UPDATE group_membership_requests")));
  assert.ok(pool.calls.some((call) => call.sql.startsWith("INSERT INTO group_audit_log") && call.values.includes("membership_request_approved")));
  assert.ok(pool.calls.some((call) => call.sql === "COMMIT"));
});

test("approval reactivates a removed account as an ordinary member", async () => {
  const pool = makePool({ member: { status: "removed" } });
  const result = await decideMembershipRequest(pool, {
    groupId: GROUP_ID,
    requestId: REQUEST_ID,
    decision: "approve",
    authenticatedUser: OWNER
  });
  assert.equal(result.memberAdded, true);
  const reactivation = pool.calls.find(call =>
    call.sql.startsWith("INSERT INTO group_memberships"));
  assert.ok(reactivation);
  assert.match(reactivation.sql, /ON CONFLICT \(group_id, eitaa_user_id\) DO UPDATE/);
  assert.match(reactivation.sql, /WHERE group_memberships\.status IN \('left', 'removed'\)/);
});

test("manager rejection records the decision without adding a member", async () => {
  const pool = makePool();
  const result = await decideMembershipRequest(pool, {
    groupId: GROUP_ID,
    requestId: REQUEST_ID,
    decision: "reject",
    authenticatedUser: OWNER
  });
  assert.equal(result.status, "rejected");
  assert.equal(result.memberAdded, false);
  assert.equal(pool.calls.some((call) => call.sql.startsWith("INSERT INTO group_memberships")), false);
  assert.ok(pool.calls.some((call) => call.sql.startsWith("INSERT INTO group_audit_log") && call.values.includes("membership_request_rejected")));
});

test("membership request approval rejects banned users and full groups", async () => {
  const banned = makePool({ member: { status: "banned" } });
  await assert.rejects(
    decideMembershipRequest(banned, {
      groupId: GROUP_ID, requestId: REQUEST_ID, decision: "approve", authenticatedUser: OWNER
    }),
    (error) => error instanceof MembershipRequestError && error.code === "member_banned"
  );

  const full = makePool({ activeCount: 20 });
  await assert.rejects(
    decideMembershipRequest(full, {
      groupId: GROUP_ID, requestId: REQUEST_ID, decision: "approve", authenticatedUser: OWNER
    }),
    (error) => error instanceof MembershipRequestError && error.code === "group_full"
  );
});

test("decisions require a pending request and a valid decision value", async () => {
  const decided = makePool({ request: {
    id: REQUEST_ID, eitaa_user_id: MEMBER.id, status: "rejected"
  } });
  await assert.rejects(
    decideMembershipRequest(decided, {
      groupId: GROUP_ID, requestId: REQUEST_ID, decision: "approve", authenticatedUser: OWNER
    }),
    (error) => error instanceof MembershipRequestError && error.code === "request_already_decided"
  );

  await assert.rejects(
    decideMembershipRequest(makePool(), {
      groupId: GROUP_ID, requestId: REQUEST_ID, decision: "maybe", authenticatedUser: OWNER
    }),
    (error) => error instanceof MembershipRequestError && error.code === "invalid_request_decision"
  );
});

test("group and request IDs are validated before database access", async () => {
  let connected = false;
  const pool = { connect: async () => { connected = true; throw new Error("unexpected"); } };
  await assert.rejects(
    createMembershipRequest(pool, { groupId: "bad", authenticatedUser: MEMBER }),
    (error) => error instanceof MembershipRequestError && error.code === "invalid_group_id"
  );
  await assert.rejects(
    decideMembershipRequest(pool, {
      groupId: GROUP_ID, requestId: "bad", decision: "approve", authenticatedUser: OWNER
    }),
    (error) => error instanceof MembershipRequestError && error.code === "invalid_request_id"
  );
  assert.equal(connected, false);
});


test("expired groups reject new membership requests before cleanup runs", async () => {
  const pool = makePool({ group: {
    id: GROUP_ID, name: "گروه منقضی", status: "active",
    visibility: "approval", max_members: 20, expired: true
  } });
  await assert.rejects(createMembershipRequest(pool, {
    groupId: GROUP_ID, authenticatedUser: MEMBER
  }), error => error instanceof MembershipRequestError && error.code === "group_expired");
  assert.ok(pool.calls.some(call => call.sql === "ROLLBACK"));
  assert.equal(pool.calls.some(call => call.sql.startsWith("INSERT INTO group_membership_requests")), false);
});


test("expired groups reject request listing and decisions as well as creation", async () => {
  const expiredGroup = {
    id: GROUP_ID, name: "گروه منقضی", status: "active",
    visibility: "approval", max_members: 20, expired: true
  };
  const listing = makePool({ group: expiredGroup });
  await assert.rejects(listPendingMembershipRequests(listing, {
    groupId: GROUP_ID, authenticatedUser: OWNER
  }), error => error instanceof MembershipRequestError && error.code === "group_expired");
  assert.ok(listing.calls.some(call => call.sql === "ROLLBACK"));
  assert.equal(listing.calls.some(call => call.sql.startsWith("SELECT r.id, r.eitaa_user_id")), false);

  const decision = makePool({ group: expiredGroup });
  await assert.rejects(decideMembershipRequest(decision, {
    groupId: GROUP_ID, requestId: REQUEST_ID,
    authenticatedUser: OWNER, decision: "approve"
  }), error => error instanceof MembershipRequestError && error.code === "group_expired");
  assert.ok(decision.calls.some(call => call.sql === "ROLLBACK"));
  assert.equal(decision.calls.some(call => call.sql.startsWith("UPDATE group_membership_requests")), false);
});
