import test from "node:test";
import assert from "node:assert/strict";
import {
  createDueGroupExpiryReminders,
  deleteExpiredGroups,
  processGroupExpiryBatch
} from "./group-expiry.js";

test("expiry reminders are inserted idempotently for the current owner", async () => {
  const calls = [];
  const pool = {
    connect: async () => ({ release() {} }),
    async query(sql, params) {
      calls.push({ sql: sql.replace(/\\s+/g, " ").trim(), params });
      return { rowCount: 3, rows: [{ id: "n1" }, { id: "n2" }, { id: "n3" }] };
    }
  };
  assert.equal(await createDueGroupExpiryReminders(pool), 3);
  assert.match(calls[0].sql, /g\.owner_id/);
  assert.match(calls[0].sql, /WITH due_groups AS MATERIALIZED/);
  assert.match(calls[0].sql, /FOR UPDATE/);
  assert.match(calls[0].sql, /g\.expires_at/);
  assert.match(calls[0].sql, /VALUES \(3\), \(2\), \(1\)/);
  assert.match(calls[0].sql, /ON CONFLICT \(event_key\) DO NOTHING/);
  assert.match(calls[0].sql, /NOW\(\) >= g\.expires_at - make_interval\(days => reminder\.days_before\)/);
  assert.match(calls[0].sql, /NOW\(\) < g\.expires_at - make_interval\(days => reminder\.days_before - 1\)/);
  assert.match(calls[0].sql, /group_expiry_reminder/);
  assert.deepEqual(calls[0].params, undefined);
});

test("expired group cleanup closes audio turns before deleting audit and group data", async () => {
  const calls = [];
  const client = {
    async query(sql, params) {
      const normalized = sql.replace(/\\s+/g, " ").trim();
      calls.push({ sql: normalized, params });
      if (normalized.startsWith("SELECT id, owner_id")) {
        return { rows: [{ id: "group-1", name: "Test", owner_id: "owner-1" }] };
      }
      if (normalized.startsWith("DELETE FROM groups")) return { rowCount: 1, rows: [{ id: "group-1" }] };
      return { rowCount: 1, rows: [] };
    },
    release() { calls.push({ sql: "RELEASE" }); }
  };
  const pool = { connect: async () => client, query: async () => ({ rowCount: 0 }) };
  const result = await deleteExpiredGroups(pool);
  assert.deepEqual(result, { deletedGroups: 1, checkedGroups: 1, batchSize: 50 });
  const sql = calls.map(call => call.sql);
  assert.equal(sql[0], "BEGIN");
  const closeTurns = sql.findIndex(value => value.startsWith("UPDATE group_audio_turns"));
  const finishTurns = sql.findIndex(value => value.startsWith("UPDATE group_audio_turns") && value.includes("state = 'ended'"));
  const auditDelete = sql.findIndex(value => value.startsWith("DELETE FROM group_audit_log"));
  const groupDelete = sql.findIndex(value => value.startsWith("DELETE FROM groups"));
  assert.ok(closeTurns > 0);
  assert.ok(finishTurns > closeTurns);
  assert.ok(auditDelete > finishTurns);
  assert.ok(groupDelete > auditDelete);
  assert.ok(sql.includes("COMMIT"));
  assert.equal(sql.some(value => value.startsWith("DELETE FROM group_audio_turns")), false);
  assert.equal(sql.some(value => value.startsWith("DELETE FROM group_audio_revocation_outbox")), false);
  assert.equal(sql.at(-1), "RELEASE");
});

test("expired group cleanup rolls back on any failure", async () => {
  const calls = [];
  const client = {
    async query(sql) {
      calls.push(sql.replace(/\\s+/g, " ").trim());
      if (sql.includes("DELETE FROM groups")) throw new Error("simulated failure");
      if (sql.startsWith("SELECT id, owner_id")) {
        return { rows: [{ id: "group-1", name: "Test", owner_id: "owner-1" }] };
      }
      return { rowCount: 1, rows: [] };
    },
    release() { calls.push("RELEASE"); }
  };
  await assert.rejects(deleteExpiredGroups({ connect: async () => client, query: async () => ({ rowCount: 0 }) }));
  assert.ok(calls.includes("ROLLBACK"));
  assert.equal(calls.at(-1), "RELEASE");
});

test("expiry worker validates batch size before acquiring a connection", async () => {
  let connected = false;
  const pool = { connect: async () => { connected = true; }, query: async () => ({ rowCount: 0 }) };
  await assert.rejects(deleteExpiredGroups(pool, { batchSize: 0 }), /invalid_batch_size/);
  await assert.rejects(deleteExpiredGroups(pool, { batchSize: 501 }), /invalid_batch_size/);
  assert.equal(connected, false);
});

test("combined expiry batch creates reminders and then deletes expired groups", async () => {
  const calls = [];
  const client = {
    async query(sql) {
      calls.push(sql.replace(/\\s+/g, " ").trim());
      if (sql.startsWith("SELECT id, owner_id")) return { rows: [] };
      return { rowCount: 0, rows: [] };
    },
    release() {}
  };
  const pool = {
    async query(sql) { calls.push(sql.replace(/\\s+/g, " ").trim()); return { rowCount: 2 }; },
    connect: async () => client
  };
  const result = await processGroupExpiryBatch(pool);
  assert.deepEqual(result, { remindersCreated: 2, deletedGroups: 0, checkedGroups: 0, batchSize: 50 });
  assert.match(calls[0], /INSERT INTO user_notifications/);
  assert.equal(calls[1], "BEGIN");
});
