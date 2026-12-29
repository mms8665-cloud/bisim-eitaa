import test from "node:test";
import assert from "node:assert/strict";
import { createGroupAudioTurn, activateGroupAudioTurn, renewGroupAudioTurn, endGroupAudioTurn, GroupAudioTurnError,
  GROUP_AUDIO_TURN_LEASE_SECONDS, GROUP_AUDIO_TURN_MAX_SECONDS } from "./group-audio-turn-repository.js";

const GROUP_ID = "123e4567-e89b-42d3-a456-426614174000";
const TURN_ID = "223e4567-e89b-42d3-a456-426614174000";
const LEASE_ID = "323e4567-e89b-42d3-a456-426614174000";
const REQUEST_KEY = "423e4567-e89b-42d3-a456-426614174000";

function makePool({ pending = false, floor = true, turnState = "creating", priorRows = [], speakerParticipantActive = true, groupExpired = false } = {}) {
  const calls = [];
  const client = {
    async query(sql, values = []) {
      const normalized = sql.replace(/\s+/g, " ").trim();
      calls.push({ sql: normalized, values });
      if (normalized.startsWith("SELECT id, status, (expires_at <= NOW()) AS expired FROM groups")) return { rows: [{ id: GROUP_ID, status: "active", expired: groupExpired }] };
      if (normalized.startsWith("SELECT status FROM group_memberships")) return { rows: [{ status: "active" }] };
      if (normalized.startsWith("SELECT participant_id FROM group_audio_turn_participants")) return { rows: speakerParticipantActive ? [{ participant_id: "speaker-participant" }] : [] };
      if (normalized.startsWith("SELECT turn.turn_id")) return { rows: floor && speakerParticipantActive ? [{ turn_id: TURN_ID, room_name: "bisim-turn-test" }] : [] };
      if (normalized.startsWith("UPDATE group_audio_floors AS floor")) return { rows: floor ? [{ expires_at: "2026-12-24T00:00:12Z" }] : [] };
      if (normalized.startsWith("SELECT request.group_id")) return { rows: priorRows };
      if (normalized.startsWith("SELECT 1 FROM group_audio_revocation_outbox")) return { rows: pending ? [{ "?column?": 1 }] : [] };
      if (normalized.startsWith("INSERT INTO group_audio_floors")) return { rows: [{ expires_at: "2026-12-23T00:00:12Z" }] };
      if (normalized.startsWith("UPDATE group_audio_turns AS turn")) return { rows: floor ? [{ turn_id: TURN_ID, room_name: "bisim-turn-test", participant_identity: "bisim-test" }] : [] };
      if (normalized.startsWith("SELECT state FROM group_audio_turns")) return { rows: [{ state: turnState }] };
      if (normalized.startsWith("SELECT group_id FROM group_audio_floors")) return { rows: floor ? [{ group_id: GROUP_ID }] : [] };
      if (normalized.startsWith("DELETE FROM group_audio_floors")) return { rows: floor ? [{ group_id: GROUP_ID }] : [] };
      return { rows: [], rowCount: 0 };
    },
    release() {}
  };
  return { calls, connect: async () => client };
}

test("turn creation atomically stores a unique room and opaque participant identity with the floor", async () => {
  const pool = makePool();
  const turn = await createGroupAudioTurn(pool, { groupId: GROUP_ID, idempotencyKey: REQUEST_KEY, authenticatedUser: { id: "speaker" } });
  assert.equal(turn.state, "creating");
  assert.equal(turn.replayed, false);
  assert.ok(pool.calls.some(x => x.sql.startsWith("INSERT INTO group_audio_turn_requests")));
  const speakerParticipant = pool.calls.find(x => x.sql.startsWith("INSERT INTO group_audio_turn_participants"));
  assert.ok(speakerParticipant, "speaker identity must be registered in the same transaction");
  assert.equal(speakerParticipant.values[1], turn.turnId);
  assert.ok(speakerParticipant.sql.includes("'speaker'"));
  assert.equal(speakerParticipant.values.length, 7);
  assert.equal(speakerParticipant.values[6], turn.participantIdentity);
  assert.match(turn.roomName, /^bisim-turn-[0-9a-f-]{36}$/i);
  assert.match(turn.participantIdentity, /^bisim-[0-9a-f-]{36}$/i);
  assert.notEqual(turn.roomName, GROUP_ID);
  const turnInsert = pool.calls.find(x => x.sql.startsWith("INSERT INTO group_audio_turns"));
  const floorInsert = pool.calls.find(x => x.sql.startsWith("INSERT INTO group_audio_floors"));
  assert.ok(turnInsert && floorInsert);
  assert.equal(turnInsert.values[0], turn.turnId);
  assert.equal(floorInsert.values[6], turn.turnId);
  assert.equal(floorInsert.values[5], turn.roomName);
  assert.equal(floorInsert.values[4], turn.participantIdentity);
  assert.ok(pool.calls.findIndex(x => x.sql.startsWith("INSERT INTO group_audio_turns")) <
    pool.calls.findIndex(x => x.sql.startsWith("INSERT INTO group_audio_floors")));
  assert.equal(pool.calls.at(-1).sql, "COMMIT");
});

test("retry with the same key returns the original turn without inserting another", async () => {
  const prior = {
    group_id: GROUP_ID, requester_eitaa_user_id: "speaker",
    turn_id: TURN_ID, lease_id: LEASE_ID, room_name: "bisim-turn-original",
    participant_identity: "bisim-original", state: "active",
    expires_at: "2026-12-24T00:00:12Z"
  };
  const pool = makePool({ priorRows: [prior] });
  const result = await createGroupAudioTurn(pool, {
    groupId: GROUP_ID, idempotencyKey: REQUEST_KEY,
    authenticatedUser: { id: "speaker" }
  });
  assert.equal(result.replayed, true);
  assert.equal(result.turnId, TURN_ID);
  assert.equal(result.leaseId, LEASE_ID);
  assert.equal(result.roomName, "bisim-turn-original");
  assert.equal(result.state, "active");
  assert.ok(!pool.calls.some(x => x.sql.startsWith("INSERT INTO group_audio_turns")));
  assert.ok(!pool.calls.some(x => x.sql.startsWith("INSERT INTO group_audio_floors")));
  assert.equal(pool.calls.at(-1).sql, "COMMIT");
});

test("an idempotency key cannot be reused by another account or group", async () => {
  const pool = makePool({ priorRows: [{
    group_id: GROUP_ID, requester_eitaa_user_id: "someone-else",
    turn_id: TURN_ID, lease_id: LEASE_ID, room_name: "bisim-turn-original",
    participant_identity: "bisim-original", state: "active", expires_at: null
  }] });
  await assert.rejects(createGroupAudioTurn(pool, {
    groupId: GROUP_ID, idempotencyKey: REQUEST_KEY,
    authenticatedUser: { id: "speaker" }
  }), error => error instanceof GroupAudioTurnError && error.code === "idempotency_key_conflict");
  assert.ok(pool.calls.some(x => x.sql === "ROLLBACK"));
});

test("pending revocation blocks creation and rolls back", async () => {
  const pool = makePool({ pending: true });
  await assert.rejects(createGroupAudioTurn(pool, {
    groupId: GROUP_ID, idempotencyKey: REQUEST_KEY, authenticatedUser: { id: "speaker" }
  }), error => error instanceof GroupAudioTurnError && error.code === "floor_revocation_pending");
  assert.ok(pool.calls.some(x => x.sql === "ROLLBACK"));
  assert.ok(!pool.calls.some(x => x.sql.startsWith("INSERT INTO group_audio_turns")));
});

test("turn renewal is restricted to the active speaker and a 25-second maximum", async () => {
  const pool = makePool();
  const renewed = await renewGroupAudioTurn(pool, {
    groupId: GROUP_ID, turnId: TURN_ID, leaseId: LEASE_ID,
    authenticatedUser: { id: "speaker" }
  });
  assert.equal(renewed.roomName, "bisim-turn-test");
  assert.equal(renewed.leaseSeconds, GROUP_AUDIO_TURN_LEASE_SECONDS);
  assert.equal(renewed.maximumTurnSeconds, GROUP_AUDIO_TURN_MAX_SECONDS);
  const eligibility = pool.calls.find(x => x.sql.startsWith("SELECT turn.turn_id"));
  assert.match(eligibility.sql, /speaker\.role = 'speaker'/);
  assert.match(eligibility.sql, /speaker\.state = 'active'/);
  assert.match(eligibility.sql, /floor\.expires_at > NOW\(\)/);
  assert.match(eligibility.sql, /turn\.created_at \+ make_interval\(secs => \$5\) > NOW\(\)/);
  assert.deepEqual(eligibility.values, [TURN_ID, GROUP_ID, LEASE_ID, "speaker", GROUP_AUDIO_TURN_MAX_SECONDS]);
  const update = pool.calls.find(x => x.sql.startsWith("UPDATE group_audio_floors AS floor"));
  assert.match(update.sql, /LEAST\(/);
  assert.deepEqual(update.values, [GROUP_ID, "speaker", LEASE_ID, TURN_ID,
    GROUP_AUDIO_TURN_LEASE_SECONDS, GROUP_AUDIO_TURN_MAX_SECONDS]);
});

test("turn renewal fails closed for a revoked speaker or missing floor", async () => {
  await assert.rejects(renewGroupAudioTurn(makePool({ speakerParticipantActive: false }), {
    groupId: GROUP_ID, turnId: TURN_ID, leaseId: LEASE_ID,
    authenticatedUser: { id: "speaker" }
  }), error => error instanceof GroupAudioTurnError && error.code === "turn_not_renewable");
  await assert.rejects(renewGroupAudioTurn(makePool({ floor: false }), {
    groupId: GROUP_ID, turnId: TURN_ID, leaseId: LEASE_ID,
    authenticatedUser: { id: "speaker" }
  }), error => error instanceof GroupAudioTurnError && error.code === "turn_not_renewable");
});

test("activation requires the exact active member, turn, lease and unexpired floor", async () => {
  const pool = makePool();
  const result = await activateGroupAudioTurn(pool, {
    groupId: GROUP_ID, turnId: TURN_ID, leaseId: LEASE_ID, authenticatedUser: { id: "speaker" }
  });
  assert.equal(result.state, "active");
  const update = pool.calls.find(x => x.sql.startsWith("UPDATE group_audio_turns AS turn"));
  assert.match(update.sql, /floor\.expires_at > NOW\(\)/);
  assert.match(update.sql, /participant\.role = 'speaker'/);
  assert.match(update.sql, /participant\.state = 'active'/);
  const speakerLock = pool.calls.find(x => x.sql.startsWith("SELECT participant_id FROM group_audio_turn_participants"));
  assert.deepEqual(speakerLock.values, [TURN_ID, GROUP_ID, LEASE_ID, "speaker"]);
  assert.deepEqual(update.values, [TURN_ID, GROUP_ID, LEASE_ID, "speaker"]);
});

test("activation rejects a speaker whose participant registry row is not active", async () => {
  const pool = makePool({ speakerParticipantActive: false });
  await assert.rejects(activateGroupAudioTurn(pool, {
    groupId: GROUP_ID, turnId: TURN_ID, leaseId: LEASE_ID, authenticatedUser: { id: "speaker" }
  }), error => error instanceof GroupAudioTurnError && error.code === "speaker_participant_not_active");
  assert.ok(!pool.calls.some(x => x.sql.startsWith("UPDATE group_audio_turns AS turn")));
  assert.ok(pool.calls.some(x => x.sql === "ROLLBACK"));
});

test("activation rejects a missing or expired floor", async () => {
  await assert.rejects(activateGroupAudioTurn(makePool({ floor: false }), {
    groupId: GROUP_ID, turnId: TURN_ID, leaseId: LEASE_ID, authenticatedUser: { id: "speaker" }
  }), error => error instanceof GroupAudioTurnError && error.code === "turn_not_activatable");
});

test("end transitions the turn and deletes only its exact floor lease", async () => {
  const pool = makePool({ turnState: "active" });
  const result = await endGroupAudioTurn(pool, {
    groupId: GROUP_ID, turnId: TURN_ID, leaseId: LEASE_ID, authenticatedUser: { id: "speaker" }
  });
  assert.equal(result.ended, true);
  const ending = pool.calls.find(x => x.sql.startsWith("UPDATE group_audio_turns SET state = 'ending'"));
  const deletion = pool.calls.find(x => x.sql.startsWith("DELETE FROM group_audio_floors"));
  assert.ok(ending && deletion);
  assert.deepEqual(deletion.values, [GROUP_ID, "speaker", LEASE_ID, TURN_ID]);
  assert.ok(pool.calls.findIndex(x => x.sql.startsWith("UPDATE group_audio_turns SET state = 'ending'")) <
    pool.calls.findIndex(x => x.sql.startsWith("DELETE FROM group_audio_floors")));
});


test("end rejects a caller who does not hold the exact floor lease", async () => {
  const pool = makePool({ floor: false, turnState: "ending" });
  await assert.rejects(endGroupAudioTurn(pool, {
    groupId: GROUP_ID, turnId: TURN_ID, leaseId: LEASE_ID, authenticatedUser: { id: "intruder" }
  }), error => error instanceof GroupAudioTurnError && error.code === "turn_floor_not_found");
  assert.ok(!pool.calls.some(x => x.sql.startsWith("DELETE FROM group_audio_floors")));
  assert.ok(pool.calls.some(x => x.sql === "ROLLBACK"));
});

test("invalid identifiers are rejected before database access", async () => {
  let connected = false;
  const pool = { connect: async () => { connected = true; throw new Error("unexpected"); } };
  await assert.rejects(createGroupAudioTurn(pool, {
    groupId: "bad", authenticatedUser: { id: "speaker" }
  }), error => error instanceof GroupAudioTurnError && error.code === "invalid_group_id");
  assert.equal(connected, false);
});


test("expired groups reject audio turn creation before any room or participant identity is created", async () => {
  const pool = makePool({ groupExpired: true });
  await assert.rejects(createGroupAudioTurn(pool, {
    groupId: GROUP_ID, idempotencyKey: REQUEST_KEY,
    authenticatedUser: { id: "speaker" }
  }), error => error instanceof GroupAudioTurnError && error.code === "group_expired");
  assert.equal(pool.calls.some(call => call.sql.startsWith("INSERT INTO group_audio_turns")), false);
  assert.equal(pool.calls.some(call => call.sql.startsWith("INSERT INTO group_audio_floors")), false);
});
