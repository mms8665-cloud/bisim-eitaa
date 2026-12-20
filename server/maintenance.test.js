import test from "node:test";
import assert from "node:assert/strict";
import { cleanupExpiredData } from "./maintenance.js";

test("cleanup uses the configured retention window and preserves audit history", async () => {
  const calls = [];
  const pool = {
    async query(sql, params) {
      calls.push({ sql, params });
      return { rowCount: calls.length === 1 ? 2 : 3 };
    }
  };

  const result = await cleanupExpiredData(pool);
  assert.deepEqual(result, {
    deletedSessions: 2,
    deletedInvitations: 3,
    retentionDays: 30
  });
  assert.equal(calls.length, 2);
  assert.match(calls[0].sql, /DELETE FROM user_sessions/);
  assert.match(calls[0].sql, /expires_at/);
  assert.match(calls[0].sql, /revoked_at/);
  assert.match(calls[1].sql, /DELETE FROM group_invites/);
  assert.match(calls[1].sql, /used_at/);
  assert.match(calls[1].sql, /expires_at/);
  for (const call of calls) assert.deepEqual(call.params, [30]);
  assert.ok(calls.every(({ sql }) => !/group_audit_log/i.test(sql)));
});

test("cleanup accepts an explicit retention window", async () => {
  const params = [];
  const pool = { async query(_sql, values) { params.push(values); return { rowCount: 0 }; } };
  const result = await cleanupExpiredData(pool, { retentionDays: 45 });
  assert.equal(result.retentionDays, 45);
  assert.deepEqual(params, [[45], [45]]);
});

test("cleanup rejects invalid configuration before issuing SQL", async () => {
  let called = false;
  const pool = { async query() { called = true; return { rowCount: 0 }; } };
  for (const retentionDays of [0, -1, 1.5, "30", 3651, NaN]) {
    await assert.rejects(
      cleanupExpiredData(pool, { retentionDays }),
      { name: "TypeError", message: "invalid_retention_days" }
    );
  }
  await assert.rejects(cleanupExpiredData(null), {
    name: "TypeError",
    message: "database_not_configured"
  });
  assert.equal(called, false);
});
