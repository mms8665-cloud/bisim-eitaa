import test from "node:test";
import assert from "node:assert/strict";
import { claimGroupAudioFloor, renewGroupAudioFloor, releaseGroupAudioFloor,
  GroupAudioFloorError, GROUP_AUDIO_FLOOR_LEASE_SECONDS } from "./group-audio-floor-repository.js";
const GROUP_ID = "123e4567-e89b-42d3-a456-426614174000";
const LEASE_ID = "223e4567-e89b-42d3-a456-426614174000";
function makePool({ group = { id: GROUP_ID, status: "active" }, member = { status: "active" }, busy = false, leaseExists = true } = {}) {
  const calls = [];
  const client = {
    async query(sql, values = []) {
      const q = sql.replace(/\\s+/g, " ").trim(); calls.push({ sql: q, values });
      if (q.startsWith("SELECT id, status, (expires_at <= NOW()) AS expired FROM groups")) return { rows: group ? [group] : [] };
      if (q.startsWith("SELECT status FROM group_memberships")) return { rows: member ? [member] : [] };
      if (q.startsWith("INSERT INTO group_audio_floors")) return { rows: busy ? [] : [{
        group_id: GROUP_ID, holder_eitaa_user_id: "speaker", lease_id: values[2], expires_at: "2026-12-21T00:00:12.000Z" }] };
      if (q.startsWith("UPDATE group_audio_floors")) return { rows: leaseExists ? [{ expires_at: "2026-12-21T00:00:12.000Z" }] : [] };
      if (q.startsWith("DELETE FROM group_audio_floors") && q.includes("RETURNING group_id"))
        return { rows: leaseExists && values[2] === LEASE_ID ? [{ group_id: GROUP_ID }] : [] };
      return { rows: [], rowCount: 0 };
    },
    release() { calls.push({ sql: "RELEASE", values: [] }); }
  };
  return { calls, connect: async () => client };
}
async function rejectsCode(promise, code) {
  await assert.rejects(promise, e => e instanceof GroupAudioFloorError && e.code === code);
}
test("claim creates a fixed-duration lease after checking active group membership", async () => {
  const pool = makePool();
  const result = await claimGroupAudioFloor(pool, { groupId: GROUP_ID, authenticatedUser: { id: "speaker" } });
  assert.equal(result.groupId, GROUP_ID); assert.equal(result.holderEitaaUserId, "speaker");
  assert.equal(result.leaseSeconds, GROUP_AUDIO_FLOOR_LEASE_SECONDS);
  assert.match(result.leaseId, /^[0-9a-f-]{36}$/i);
  const insert = pool.calls.find(x => x.sql.startsWith("INSERT INTO group_audio_floors"));
  assert.deepEqual(insert.values, [GROUP_ID, "speaker", result.leaseId, 12]);
  assert.equal(pool.calls.at(-2).sql, "COMMIT");
});
test("a busy group rejects a second floor claim", async () => {
  const pool = makePool({ busy: true });
  await rejectsCode(claimGroupAudioFloor(pool, { groupId: GROUP_ID, authenticatedUser: { id: "speaker" } }), "floor_busy");
  assert.ok(pool.calls.some(x => x.sql === "ROLLBACK"));
});
test("inactive groups and members cannot claim the floor", async () => {
  await rejectsCode(claimGroupAudioFloor(makePool({ group: { id: GROUP_ID, status: "suspended" } }),
    { groupId: GROUP_ID, authenticatedUser: { id: "speaker" } }), "group_not_active");
  await rejectsCode(claimGroupAudioFloor(makePool({ member: { status: "left" } }),
    { groupId: GROUP_ID, authenticatedUser: { id: "speaker" } }), "actor_not_active_member");
});
test("renewal requires the same unexpired lease and active membership", async () => {
  const pool = makePool();
  const renewed = await renewGroupAudioFloor(pool, { groupId: GROUP_ID, authenticatedUser: { id: "speaker" }, leaseId: LEASE_ID });
  assert.equal(renewed.leaseId, LEASE_ID);
  const update = pool.calls.find(x => x.sql.startsWith("UPDATE group_audio_floors"));
  assert.deepEqual(update.values, [GROUP_ID, "speaker", LEASE_ID, 12]);
  assert.match(update.sql, /expires_at > NOW\(\)/);
  await rejectsCode(renewGroupAudioFloor(makePool({ leaseExists: false }), {
    groupId: GROUP_ID, authenticatedUser: { id: "speaker" }, leaseId: LEASE_ID
  }), "floor_lease_not_found");
});
test("release is bound to holder and lease UUID", async () => {
  const result = await releaseGroupAudioFloor(makePool(), { groupId: GROUP_ID, authenticatedUser: { id: "speaker" }, leaseId: LEASE_ID });
  assert.deepEqual(result, { groupId: GROUP_ID, released: true });
  const stale = await releaseGroupAudioFloor(makePool({ leaseExists: false }), {
    groupId: GROUP_ID, authenticatedUser: { id: "speaker" }, leaseId: LEASE_ID
  });
  assert.deepEqual(stale, { groupId: GROUP_ID, released: false });
});
test("malformed identifiers are rejected before connecting", async () => {
  let connected = false; const pool = { connect: async () => { connected = true; throw Error("unexpected"); } };
  await rejectsCode(claimGroupAudioFloor(pool, { groupId: "bad", authenticatedUser: { id: "speaker" } }), "invalid_group_id");
  await rejectsCode(releaseGroupAudioFloor(pool, { groupId: GROUP_ID, authenticatedUser: { id: "speaker" }, leaseId: "bad" }), "invalid_lease_id");
  assert.equal(connected, false);
});


test("expired groups reject new and renewed PTT floor leases", async () => {
  const expired = makePool({ group: { id: GROUP_ID, status: "active", expired: true } });
  await rejectsCode(claimGroupAudioFloor(expired, {
    groupId: GROUP_ID, authenticatedUser: { id: "speaker" }
  }), "group_expired");
  await rejectsCode(renewGroupAudioFloor(expired, {
    groupId: GROUP_ID, authenticatedUser: { id: "speaker" }, leaseId: LEASE_ID
  }), "group_expired");
  assert.equal(expired.calls.some(call => call.sql.startsWith("INSERT INTO group_audio_floors")), false);
  assert.equal(expired.calls.some(call => call.sql.startsWith("UPDATE group_audio_floors")), false);
});
