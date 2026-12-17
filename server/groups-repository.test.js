import test from "node:test";
import assert from "node:assert/strict";
import { createGroupInDatabase, GroupPersistenceError } from "./groups-repository.js";

function makePool({ failAt } = {}) {
  const calls = [];
  const client = {
    async query(sql, values = []) {
      const normalized = sql.replace(/\s+/g, " ").trim();
      calls.push({ sql: normalized, values });
      if (failAt && normalized.startsWith(failAt)) {
        const error = new Error("simulated database failure");
        error.code = "23505";
        error.constraint = "groups_created_by_key";
        throw error;
      }
      if (normalized.startsWith("INSERT INTO groups")) {
        return { rows: [{
          id: values[0],
          name: values[1],
          category: values[2],
          visibility: values[3],
          created_by: values[4],
          owner_id: values[4],
          max_members: values[5],
          status: "active",
          created_at: "2026-12-17T00:00:00.000Z"
        }] };
      }
      return { rows: [] };
    },
    release() { calls.push({ sql: "RELEASE", values: [] }); }
  };
  return { calls, connect: async () => client };
}

const validInput = {
  authenticatedUser: { id: "eitaa-123", firstName: "Test", username: "tester" },
  name: "گروه آزمایشی",
  category: "factory",
  visibility: "private"
};

test("group creation inserts user, group and owner membership in one transaction", async () => {
  const pool = makePool();
  const group = await createGroupInDatabase(pool, validInput);
  assert.equal(group.createdBy, "eitaa-123");
  assert.equal(group.ownerId, "eitaa-123");
  assert.equal(group.maxMembers, 20);
  assert.equal(pool.calls[0].sql, "BEGIN");
  assert.ok(pool.calls.some((call) => call.sql.startsWith("INSERT INTO users")));
  assert.ok(pool.calls.some((call) => call.sql.startsWith("INSERT INTO groups")));
  assert.ok(pool.calls.some((call) => call.sql.startsWith("INSERT INTO group_memberships")));
  assert.equal(pool.calls.at(-2).sql, "COMMIT");
  assert.equal(pool.calls.at(-1).sql, "RELEASE");
});

test("invalid group input is rejected before acquiring a database connection", async () => {
  let connected = false;
  const pool = { connect: async () => { connected = true; throw new Error("unexpected"); } };
  await assert.rejects(
    createGroupInDatabase(pool, { ...validInput, name: " " }),
    (error) => error instanceof GroupPersistenceError && error.code === "invalid_group_name"
  );
  assert.equal(connected, false);
});

test("only a verified session identity is accepted as the creator identity", async () => {
  const pool = makePool();
  await assert.rejects(
    createGroupInDatabase(pool, {
      ...validInput,
      authenticatedUser: null,
      ownerId: "attacker-controlled-id"
    }),
    (error) => error instanceof GroupPersistenceError && error.code === "invalid_authenticated_user"
  );
  assert.equal(pool.calls.length, 0);
});

test("database one-group constraint is translated to a stable domain error and rolled back", async () => {
  const pool = makePool({ failAt: "INSERT INTO groups" });
  await assert.rejects(
    createGroupInDatabase(pool, validInput),
    (error) => error instanceof GroupPersistenceError && error.code === "group_creation_limit_reached"
  );
  assert.ok(pool.calls.some((call) => call.sql === "ROLLBACK"));
  assert.equal(pool.calls.at(-1).sql, "RELEASE");
});
