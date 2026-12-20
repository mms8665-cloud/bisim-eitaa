import test from "node:test";
import assert from "node:assert/strict";
import { deleteAccountAndOwnedGroups, AccountDeletionError } from "./account-deletion-repository.js";

function fakePool({ failOn = null, accountExists = true } = {}) {
  const calls = [];
  let released = false;
  const client = {
    async query(sql, params = []) {
      calls.push({ sql: sql.replace(/\s+/g, " ").trim(), params });
      if (failOn && sql.includes(failOn)) throw new Error("simulated database failure");
      if (sql.includes("SELECT eitaa_user_id FROM users")) {
        return { rowCount: accountExists ? 1 : 0, rows: accountExists ? [{ eitaa_user_id: "account-1" }] : [] };
      }
      if (sql.includes("DELETE FROM users")) {
        return { rowCount: 1, rows: [{ eitaa_user_id: "account-1" }] };
      }
      return { rowCount: 1, rows: [] };
    },
    release() { released = true; }
  };
  return {
    pool: { async connect() { return client; } },
    calls,
    isReleased: () => released
  };
}

test("account deletion is transactional and removes owned groups before the user", async () => {
  const fake = fakePool();
  const result = await deleteAccountAndOwnedGroups(fake.pool, { id: "account-1" });
  assert.deepEqual(result, { deleted: true });
  const sql = fake.calls.map(call => call.sql);
  assert.equal(sql[0], "BEGIN");
  assert.ok(sql.indexOf("DELETE FROM groups WHERE owner_id = $1") < sql.indexOf("DELETE FROM users WHERE eitaa_user_id = $1 RETURNING eitaa_user_id"));
  assert.ok(sql.includes("UPDATE group_membership_requests SET decided_by = NULL WHERE decided_by = $1"));
  const auditScrub = fake.calls.find(call => call.sql.includes("UPDATE group_audit_log"));
  assert.ok(auditScrub);
  assert.ok(auditScrub.sql.includes("targetEitaaUserId"));
  assert.ok(auditScrub.sql.includes("invitedEitaaUserId"));
  assert.ok(auditScrub.sql.includes("memberEitaaUserId"));
  assert.ok(sql.includes("UPDATE group_audit_log SET actor_eitaa_user_id = NULL WHERE actor_eitaa_user_id = $1"));
  assert.equal(sql.at(-1), "COMMIT");
  assert.equal(fake.isReleased(), true);
});

test("account deletion rolls back on any database failure and releases the client", async () => {
  const fake = fakePool({ failOn: "DELETE FROM users" });
  await assert.rejects(
    deleteAccountAndOwnedGroups(fake.pool, { id: "account-1" }),
    /simulated database failure/
  );
  const sql = fake.calls.map(call => call.sql);
  assert.equal(sql.at(-1), "ROLLBACK");
  assert.equal(sql.includes("COMMIT"), false);
  assert.equal(fake.isReleased(), true);
});

test("missing account is not deleted and transaction is rolled back", async () => {
  const fake = fakePool({ accountExists: false });
  assert.deepEqual(await deleteAccountAndOwnedGroups(fake.pool, { id: "account-1" }), { deleted: false });
  const sql = fake.calls.map(call => call.sql);
  assert.equal(sql.at(-1), "ROLLBACK");
  assert.equal(sql.some(value => value.startsWith("DELETE FROM groups")), false);
  assert.equal(fake.isReleased(), true);
});

test("invalid identity is rejected before connecting", async () => {
  let connected = false;
  await assert.rejects(
    deleteAccountAndOwnedGroups({ async connect() { connected = true; } }, { id: " " }),
    error => error instanceof AccountDeletionError && error.code === "invalid_authenticated_user"
  );
  assert.equal(connected, false);
});
