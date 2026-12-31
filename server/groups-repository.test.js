import test from "node:test";
import assert from "node:assert/strict";
import { createGroupInDatabase, findGroupOwnedByUser, listDiscoverableGroups, GroupPersistenceError } from "./groups-repository.js";

function makePool({ failAt } = {}) {
  const calls = [];
  const client = {
    async query(sql, values = []) {
      const normalized = sql.replace(/\s+/g, " ").trim();
      calls.push({ sql: normalized, values });
      if (failAt && normalized.startsWith(failAt)) {
        const error = new Error("simulated database failure");
        error.code = "23505";
        error.constraint = "groups_one_non_deleted_group_per_owner_idx";
        throw error;
      }
      if (normalized.startsWith("UPDATE users")) return { rowCount: 1, rows: [] };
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
          created_at: "2026-12-17T00:00:00.000Z",
          expires_at: "2027-01-31T00:00:00.000Z"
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

test("free group capacity is fixed at 20 and cannot be overridden by client input", async () => {
  const pool = makePool();
  const group = await createGroupInDatabase(pool, {
    ...validInput,
    maxMembers: 50,
    plan: "subscription_3_month"
  });
  assert.equal(group.maxMembers, 20);
  assert.equal(group.expiresAt, "2027-01-31T00:00:00.000Z");
  const insert = pool.calls.find((call) => call.sql.startsWith("INSERT INTO groups"));
  assert.ok(insert);
  assert.equal(insert.values[5], 20);
  assert.ok(insert.sql.includes("expires_at"));
  assert.ok(insert.sql.includes("NOW() + INTERVAL '45 days'"));
});

test("group creation updates the existing authenticated user, group and owner membership in one transaction", async () => {
  const pool = makePool();
  const group = await createGroupInDatabase(pool, validInput);
  assert.equal(group.createdBy, "eitaa-123");
  assert.equal(group.ownerId, "eitaa-123");
  assert.equal(group.maxMembers, 20);
  assert.equal(pool.calls[0].sql, "BEGIN");
  assert.ok(pool.calls.some((call) => call.sql.startsWith("UPDATE users")));
  assert.equal(pool.calls.some((call) => call.sql.startsWith("INSERT INTO users")), false);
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


test("group lookup uses the verified account ID and maps the database row", async () => {
  const calls = [];
  const pool = {
    async query(sql, values) {
      calls.push({ sql: sql.replace(/\s+/g, " ").trim(), values });
      return { rows: [{
        id: "group-1",
        name: "گروه آزمایشی",
        category: "factory",
        visibility: "private",
        created_by: "eitaa-123",
        owner_id: "eitaa-123",
        max_members: 20,
        status: "active",
        created_at: "2026-12-18T00:00:00.000Z",
        expires_at: "2027-02-01T00:00:00.000Z"
      }] };
    }
  };

  const group = await findGroupOwnedByUser(pool, {
    id: " eitaa-123 ",
    firstName: "Test"
  });

  assert.equal(calls.length, 1);
  assert.ok(calls[0].sql.includes("WHERE owner_id = $1 AND status <> 'deleted'"));
  assert.deepEqual(calls[0].values, ["eitaa-123"]);
  assert.deepEqual(group, {
    id: "group-1",
    name: "گروه آزمایشی",
    category: "factory",
    visibility: "private",
    createdBy: "eitaa-123",
    ownerId: "eitaa-123",
    maxMembers: 20,
    status: "active",
    createdAt: "2026-12-18T00:00:00.000Z",
    expiresAt: "2027-02-01T00:00:00.000Z"
  });
});

test("group lookup returns null when the authenticated account has not created a group", async () => {
  const pool = { query: async () => ({ rows: [] }) };
  assert.equal(
    await findGroupOwnedByUser(pool, { id: "eitaa-new-user" }),
    null
  );
});

test("group lookup rejects an unverified or malformed account identity", async () => {
  let queried = false;
  const pool = {
    query: async () => {
      queried = true;
      return { rows: [] };
    }
  };
  await assert.rejects(
    findGroupOwnedByUser(pool, null),
    (error) => error instanceof GroupPersistenceError &&
      error.code === "invalid_authenticated_user"
  );
  assert.equal(queried, false);
});

test("group lookup reports a missing database configuration", async () => {
  await assert.rejects(
    findGroupOwnedByUser(null, { id: "eitaa-123" }),
    (error) => error instanceof GroupPersistenceError &&
      error.code === "database_not_configured"
  );
});


test("public group discovery queries active public groups and exposes no member identities", async () => {
  const calls = [];
  const pool = {
    async query(sql, values) {
      calls.push({ sql: sql.replace(/\s+/g, " ").trim(), values });
      return { rows: [{
        id: "public-group",
        name: "گروه عمومی",
        category: "factory",
        active_members: 3,
        max_members: 20,
        created_at: "2026-12-18T00:00:00.000Z"
      }] };
    }
  };

  const page = await listDiscoverableGroups(pool, { query: "عمومی", limit: 10 });
  assert.ok(calls[0].sql.includes("g.visibility = 'public'"));
  assert.ok(calls[0].sql.includes("g.status = 'active'"));
  assert.ok(calls[0].sql.includes("g.expires_at > NOW()"));
  assert.ok(calls[0].sql.includes("ORDER BY g.created_at DESC, g.id"));
  assert.ok(calls[0].sql.includes("LIMIT $3 OFFSET $4"));
  assert.deepEqual(calls[0].values, ["عمومی", "%عمومی%", 11, 0]);
  assert.deepEqual(page, { groups: [{
    id: "public-group", name: "گروه عمومی", category: "factory",
    activeMembers: 3, maxMembers: 20, createdAt: "2026-12-18T00:00:00.000Z"
  }], nextOffset: null });
  assert.equal(Object.hasOwn(page.groups[0], "eitaaUserId"), false);
});

test("public group discovery returns a stable next offset after a full page", async () => {
  const rows = Array.from({ length: 21 }, (_, index) => ({
    id: "group-" + index, name: "Public group " + index, category: "factory",
    active_members: 2, max_members: 20, created_at: "2026-12-18T00:00:00.000Z"
  }));
  const calls = [];
  const pool = { async query(sql, values) {
    calls.push({ sql: sql.replace(/\s+/g, " ").trim(), values });
    return { rows };
  }};
  const page = await listDiscoverableGroups(pool, { query: "Public", limit: 20, offset: 40 });
  assert.equal(page.groups.length, 20);
  assert.equal(page.nextOffset, 60);
  assert.deepEqual(calls[0].values, ["Public", "%Public%", 21, 40]);
});

test("public group discovery rejects invalid search options before querying", async () => {
  let queried = false;
  const pool = { query: async () => { queried = true; return { rows: [] }; } };
  await assert.rejects(
    listDiscoverableGroups(pool, { query: "x".repeat(61) }),
    error => error instanceof GroupPersistenceError && error.code === "invalid_group_search"
  );
  await assert.rejects(
    listDiscoverableGroups(pool, { limit: 21 }),
    error => error instanceof GroupPersistenceError && error.code === "invalid_group_search"
  );
  await assert.rejects(
    listDiscoverableGroups(pool, { offset: 100_001 }),
    error => error instanceof GroupPersistenceError && error.code === "invalid_group_search"
  );
  await assert.rejects(
    listDiscoverableGroups(pool, { offset: 1.5 }),
    error => error instanceof GroupPersistenceError && error.code === "invalid_group_search"
  );
  assert.equal(queried, false);
});


test("group creation cannot recreate an account deleted after its session was resolved", async () => {
  const calls = [];
  const client = {
    async query(sql) {
      const normalized = sql.replace(/\\s+/g, " ").trim();
      calls.push(normalized);
      if (normalized.startsWith("UPDATE users")) return { rowCount: 0, rows: [] };
      return { rows: [] };
    },
    release() { calls.push("RELEASE"); }
  };
  const pool = { connect: async () => client };
  await assert.rejects(
    createGroupInDatabase(pool, validInput),
    error => error instanceof GroupPersistenceError &&
      error.code === "authenticated_user_not_found"
  );
  assert.ok(calls.includes("ROLLBACK"));
  assert.equal(calls.some(sql => sql.startsWith("INSERT INTO users")), false);
  assert.equal(calls.some(sql => sql.startsWith("INSERT INTO groups")), false);
  assert.equal(calls.at(-1), "RELEASE");
});
