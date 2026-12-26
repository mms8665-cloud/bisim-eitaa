import test from "node:test";
import assert from "node:assert/strict";
import {
  createSessionInDatabase,
  findSessionUser,
  getBearerToken,
  hashSessionToken,
  revokeSession
} from "./sessions-repository.js";

function fakePool({ insertResult = { rows: [{ expires_at: "2030-01-01T00:00:00.000Z" }] }, queryResult = { rows: [], rowCount: 0 }, failAt = null } = {}) {
  const calls = [];
  const client = {
    async query(sql, values) {
      calls.push({ sql, values });
      if (sql === failAt) throw new Error("simulated database failure");
      if (sql.includes("SELECT welcome_message_status")) {
        return { rows: [{ welcome_message_status: "pending" }], rowCount: 1 };
      }
      if (sql.includes("RETURNING expires_at")) return insertResult;
      return { rows: [], rowCount: 1 };
    },
    release() { calls.push({ sql: "RELEASE" }); }
  };
  return {
    calls,
    connect: async () => client,
    query: async (sql, values) => {
      calls.push({ sql, values });
      return queryResult;
    }
  };
}

const user = { id: "eitaa-user-42", firstName: "Sample", username: "sample_user" };

test("session creation stores only a SHA-256 token hash and commits user plus session", async () => {
  const pool = fakePool();
  const session = await createSessionInDatabase(pool, user);
  assert.match(session.token, /^[A-Za-z0-9_-]{40,}$/);
  assert.equal(session.expiresIn, 604800);
  assert.equal(session.welcomeMessageStatus, "pending");
  assert.equal(pool.calls[0].sql, "BEGIN");
  assert.match(pool.calls[1].sql, /INSERT INTO users/);
  assert.match(pool.calls[2].sql, /SELECT welcome_message_status/);
  assert.match(pool.calls[3].sql, /INSERT INTO user_sessions/);
  assert.equal(pool.calls[3].values[0], hashSessionToken(session.token));
  assert.notEqual(pool.calls[3].values[0], session.token);
  assert.equal(pool.calls[4].sql, "COMMIT");
  assert.equal(pool.calls.at(-1).sql, "RELEASE");
});

test("session creation rejects invalid user before opening a database connection", async () => {
  let connected = false;
  const pool = { connect: async () => { connected = true; } };
  await assert.rejects(createSessionInDatabase(pool, { id: 7 }), /Invalid authenticated user/);
  assert.equal(connected, false);
});

test("session creation rolls back on database error and always releases the client", async () => {
  const pool = fakePool({ failAt: "COMMIT" });
  await assert.rejects(createSessionInDatabase(pool, user), /simulated database failure/);
  assert.equal(pool.calls.some((call) => call.sql === "ROLLBACK"), true);
  assert.equal(pool.calls.at(-1).sql, "RELEASE");
});

test("session lookup hashes the presented token and returns only an active session user", async () => {
  const pool = fakePool({
    queryResult: { rows: [{ id: user.id, firstName: user.firstName, username: user.username }] }
  });
  const token = "A".repeat(43);
  const result = await findSessionUser(pool, token);
  assert.equal(result.id, user.id);
  assert.equal(pool.calls[0].values[0], hashSessionToken(token));
  assert.match(pool.calls[0].sql, /revoked_at IS NULL/);
  assert.match(pool.calls[0].sql, /expires_at > NOW\(\)/);
});

test("revoking a session updates only a currently active matching hash", async () => {
  const pool = fakePool({ queryResult: { rows: [{ token_hash: "x" }], rowCount: 1 } });
  const token = "B".repeat(43);
  assert.equal(await revokeSession(pool, token), true);
  assert.equal(pool.calls[0].values[0], hashSessionToken(token));
  assert.match(pool.calls[0].sql, /revoked_at IS NULL/);
});

test("bearer token parser accepts only a well-formed authorization header", () => {
  assert.equal(getBearerToken({ headers: { authorization: `Bearer ${"C".repeat(43)}` } }), "C".repeat(43));
  assert.equal(getBearerToken({ headers: { authorization: "Basic abc" } }), null);
  assert.equal(getBearerToken({ headers: {} }), null);
});
