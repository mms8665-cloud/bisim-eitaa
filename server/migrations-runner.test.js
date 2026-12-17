import test from "node:test";
import assert from "node:assert/strict";
import { runMigrations } from "./migrations-runner.js";

function makePool({ applied = [], failOn = null } = {}) {
  const calls = [];
  const versions = new Set(applied);
  const client = {
    async query(sql, values = []) {
      calls.push({ sql, values });
      if (sql === failOn) throw new Error("simulated SQL failure");
      if (sql === "SELECT version FROM schema_migrations") {
        return { rows: [...versions].map((version) => ({ version })) };
      }
      if (sql.startsWith("INSERT INTO schema_migrations")) {
        versions.add(values[0]);
      }
      return { rows: [], rowCount: 1 };
    },
    release() { calls.push({ sql: "RELEASE" }); }
  };
  return { calls, versions, connect: async () => client };
}

const files = ["002_user_sessions.sql", "notes.txt", "001_initial_schema.sql", "bad-name.sql"];

test("migrations run in filename order and record each applied version", async () => {
  const pool = makePool();
  const read = [];
  const result = await runMigrations(pool, {
    migrationsDirectory: "/virtual/migrations",
    readdirFn: async () => files,
    readFileFn: async (url) => {
      const name = String(url).split("/").at(-1);
      read.push(name);
      return `SELECT '${name}';`;
    }
  });
  assert.deepEqual(result, ["001_initial_schema.sql", "002_user_sessions.sql"]);
  assert.deepEqual(read, ["001_initial_schema.sql", "002_user_sessions.sql"]);
  assert.equal(pool.versions.size, 2);
  assert.equal(pool.calls[0].sql, "SELECT pg_advisory_lock($1)");
  assert.equal(pool.calls.at(-2).sql, "SELECT pg_advisory_unlock($1)");
  assert.equal(pool.calls.at(-1).sql, "RELEASE");
});

test("already applied migrations are skipped", async () => {
  const pool = makePool({ applied: ["001_initial_schema.sql", "002_user_sessions.sql"] });
  let reads = 0;
  const result = await runMigrations(pool, {
    migrationsDirectory: "/virtual/migrations",
    readdirFn: async () => files,
    readFileFn: async () => { reads += 1; return "SELECT 1;"; }
  });
  assert.deepEqual(result, []);
  assert.equal(reads, 0);
});

test("failed migration rolls back and still releases the advisory lock", async () => {
  const pool = makePool({ failOn: "SELECT '001_initial_schema.sql';" });
  await assert.rejects(
    runMigrations(pool, {
      migrationsDirectory: "/virtual/migrations",
      readdirFn: async () => files,
      readFileFn: async () => "SELECT '001_initial_schema.sql';"
    }),
    /simulated SQL failure/
  );
  assert.equal(pool.calls.some((call) => call.sql === "ROLLBACK"), true);
  assert.equal(pool.calls.some((call) => call.sql === "SELECT pg_advisory_unlock($1)"), true);
  assert.equal(pool.calls.at(-1).sql, "RELEASE");
});

test("migration runner rejects missing database pool", async () => {
  await assert.rejects(runMigrations(null), /database_not_configured/);
});
