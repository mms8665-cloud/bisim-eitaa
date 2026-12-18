import test from "node:test";
import assert from "node:assert/strict";
import {
  GroupMembersError,
  listActiveGroupMembers
} from "./group-members-repository.js";

const GROUP_ID = "123e4567-e89b-42d3-a456-426614174000";
const USER = { id: "owner-eitaa-id" };

test("active group members are listed only through the authenticated account identity", async () => {
  const calls = [];
  const pool = {
    async query(sql, values) {
      calls.push({ sql: sql.replace(/\s+/g, " ").trim(), values });
      return { rows: [
        {
          group_id: GROUP_ID,
          group_name: "گروه آزمایشی",
          max_members: 20,
          eitaa_user_id: "owner-eitaa-id",
          first_name: "مدیر",
          username: "group_owner",
          role: "owner",
          joined_at: "2026-12-18T00:00:00.000Z"
        },
        {
          group_id: GROUP_ID,
          group_name: "گروه آزمایشی",
          max_members: 20,
          eitaa_user_id: "member-eitaa-id",
          first_name: "عضو",
          username: null,
          role: "member",
          joined_at: "2026-12-18T01:00:00.000Z"
        }
      ] };
    }
  };

  const result = await listActiveGroupMembers(pool, {
    groupId: GROUP_ID,
    authenticatedUser: USER
  });

  assert.deepEqual(calls[0].values, [GROUP_ID, USER.id]);
  assert.match(calls[0].sql, /actor\.status = 'active'/);
  assert.match(calls[0].sql, /gm\.status = 'active'/);
  assert.deepEqual(result, {
    groupId: GROUP_ID,
    groupName: "گروه آزمایشی",
    maxMembers: 20,
    activeMembers: 2,
    members: [
      {
        eitaaUserId: "owner-eitaa-id",
        firstName: "مدیر",
        username: "group_owner",
        role: "owner",
        joinedAt: "2026-12-18T00:00:00.000Z"
      },
      {
        eitaaUserId: "member-eitaa-id",
        firstName: "عضو",
        username: null,
        role: "member",
        joinedAt: "2026-12-18T01:00:00.000Z"
      }
    ]
  });
});

test("non-members and inactive groups are not given a roster", async () => {
  const pool = { query: async () => ({ rows: [] }) };
  assert.equal(await listActiveGroupMembers(pool, {
    groupId: GROUP_ID,
    authenticatedUser: USER
  }), null);
});

test("invalid group and account identifiers are rejected before database access", async () => {
  let queried = false;
  const pool = {
    query: async () => {
      queried = true;
      return { rows: [] };
    }
  };

  await assert.rejects(
    listActiveGroupMembers(pool, { groupId: "not-a-uuid", authenticatedUser: USER }),
    (error) => error instanceof GroupMembersError && error.code === "invalid_group_id"
  );
  await assert.rejects(
    listActiveGroupMembers(pool, { groupId: GROUP_ID, authenticatedUser: null }),
    (error) => error instanceof GroupMembersError && error.code === "invalid_authenticated_user"
  );
  assert.equal(queried, false);
});

test("missing database configuration is reported explicitly", async () => {
  await assert.rejects(
    listActiveGroupMembers(null, { groupId: GROUP_ID, authenticatedUser: USER }),
    (error) => error instanceof GroupMembersError && error.code === "database_not_configured"
  );
});
