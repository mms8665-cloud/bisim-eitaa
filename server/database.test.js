import test from "node:test";
import assert from "node:assert/strict";
import { checkDatabase, createDatabasePool } from "./database.js";

test("database pool is not created when DATABASE_URL is absent", async () => {
  let loaded = false;
  const pool = await createDatabasePool({
    databaseUrl: "",
    loadPg: async () => { loaded = true; return {}; }
  });
  assert.equal(pool, null);
  assert.equal(loaded, false);
});

test("database pool uses bounded connections and verifies TLS by default", async () => {
  let options;
  class FakePool { constructor(value) { options = value; } }
  const pool = await createDatabasePool({
    databaseUrl: "postgresql://user:password@example.invalid/db",
    sslMode: "require",
    loadPg: async () => ({ Pool: FakePool })
  });
  assert.ok(pool instanceof FakePool);
  assert.equal(options.max, 10);
  assert.equal(options.connectionTimeoutMillis, 5000);
  assert.deepEqual(options.ssl, { rejectUnauthorized: true });
  assert.equal(options.connectionString, "postgresql://user:password@example.invalid/db");
});

test("TLS can be disabled only through an explicit local-development setting", async () => {
  let options;
  class FakePool { constructor(value) { options = value; } }
  await createDatabasePool({
    databaseUrl: "postgresql://localhost/test",
    sslMode: "disable",
    loadPg: async () => ({ Pool: FakePool })
  });
  assert.equal(options.ssl, false);
});

test("invalid SSL mode is rejected before loading the driver", async () => {
  let loaded = false;
  await assert.rejects(
    createDatabasePool({
      databaseUrl: "postgresql://localhost/test",
      sslMode: "insecure",
      loadPg: async () => { loaded = true; return {}; }
    }),
    /DATABASE_SSL/
  );
  assert.equal(loaded, false);
});

test("missing PostgreSQL driver produces a safe startup error", async () => {
  await assert.rejects(
    createDatabasePool({
      databaseUrl: "postgresql://localhost/test",
      loadPg: async () => { throw new Error("private package details"); }
    }),
    /PostgreSQL driver is unavailable/
  );
});

test("database readiness executes a minimal query", async () => {
  const calls = [];
  const pool = { query: async (sql) => { calls.push(sql); return { rows: [{ "?column?": 1 }] }; } };
  assert.equal(await checkDatabase(pool), true);
  assert.deepEqual(calls, ["SELECT 1"]);
});

test("database readiness returns false when no pool is configured", async () => {
  assert.equal(await checkDatabase(null), false);
});
