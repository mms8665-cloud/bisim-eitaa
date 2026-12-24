import test from "node:test";
import assert from "node:assert/strict";
import { createGroupAudioApiService } from "./group-audio-api-service.js";

const pool = { connect() {} };
const user = { id: "verified-eitaa-account" };
const queueRequestId = "523e4567-e89b-42d3-a456-426614174000";
const turn = {
  groupId: "group-id", turnId: "turn-id", leaseId: "lease-id",
  roomName: "bisim-turn-room", participantIdentity: "bisim-speaker",
  state: "active", expiresAt: new Date(Date.now() + 10_000).toISOString(),
  speakerParticipantState: "active", replayed: false
};

test("start provisions and activates with authenticated identity, then issues speaker token", async () => {
  const calls = [];
  const service = createGroupAudioApiService({
    pool,
    provisionRoom: async value => ({ provisioned: true, ...value }),
    issueToken: async (_pool, input) => {
      calls.push(["token", input]);
      return { token: "signed", roomName: turn.roomName, role: "speaker",
        tokenTtlSeconds: 8, tokenExpiresAt: new Date().toISOString() };
    },
    provisionTurn: async (_pool, input, options) => {
      calls.push(["provision", input, options]);
      return turn;
    }
  });
  const result = await service.start({
    groupId: "group-id", idempotencyKey: "request-key", queueRequestId, authenticatedUser: user
  });
  assert.equal(result.role, "speaker");
  assert.equal(result.token, "signed");
  assert.equal(calls[0][1].authenticatedUser, user);
  assert.deepEqual(calls[1][1], {
    groupId: "group-id", turnId: "turn-id", authenticatedUser: user
  });
});

test("start rejects a speaker token for a different room or role", async () => {
  for (const issued of [
    { token: "wrong-room", roomName: "another-room", role: "speaker" },
    { token: "wrong-role", roomName: turn.roomName, role: "listener" }
  ]) {
    const service = createGroupAudioApiService({
      pool,
      provisionRoom: async () => {},
      provisionTurn: async () => turn,
      issueToken: async () => issued
    });
    await assert.rejects(
      service.start({ groupId: "group-id", idempotencyKey: "request-key", queueRequestId, authenticatedUser: user }),
      { code: "audio_speaker_token_binding_mismatch" }
    );
  }
});

test("listener joins only through server registry and receives listener token", async () => {
  const calls = [];
  const service = createGroupAudioApiService({
    pool, provisionRoom: async () => {},
    registerListener: async (_pool, input) => {
      calls.push(["listener", input]);
      return { room_name: turn.roomName, replayed: false };
    },
    issueToken: async (_pool, input) => {
      calls.push(["token", input]);
      return { token: "listener-jwt", roomName: turn.roomName, role: "listener",
        tokenTtlSeconds: 7, tokenExpiresAt: new Date().toISOString() };
    }
  });
  const result = await service.listen({ groupId: "group-id", turnId: "turn-id", authenticatedUser: user });
  assert.equal(result.role, "listener");
  assert.equal(calls[0][1].authenticatedUser, user);
  assert.equal(calls[1][1].authenticatedUser, user);
});

test("renew rejects a refreshed token for a different turn room", async () => {
  const service = createGroupAudioApiService({
    pool, provisionRoom: async () => {},
    renewTurn: async () => ({ roomName: turn.roomName }),
    issueToken: async () => ({ token: "wrong-room", roomName: "another-room", role: "speaker" })
  });
  await assert.rejects(
    service.renew({ groupId: "group-id", turnId: "turn-id", leaseId: "lease-id", authenticatedUser: user }),
    { code: "audio_speaker_token_binding_mismatch" }
  );
});

test("listener rejects a token whose room does not match registered participant", async () => {
  const service = createGroupAudioApiService({
    pool, provisionRoom: async () => {},
    registerListener: async () => ({ room_name: turn.roomName }),
    issueToken: async () => ({ token: "x", roomName: "different-room", role: "listener" })
  });
  await assert.rejects(
    service.listen({ groupId: "group-id", turnId: "turn-id", authenticatedUser: user }),
    { code: "audio_listener_token_binding_mismatch" }
  );
});

test("renew persists exact lease before issuing refreshed speaker token", async () => {
  const calls = [];
  const service = createGroupAudioApiService({
    pool, provisionRoom: async () => {},
    renewTurn: async (_pool, input) => { calls.push(["renew", input]); return { roomName: turn.roomName }; },
    issueToken: async (_pool, input) => {
      calls.push(["token", input]);
      return { token: "refreshed", roomName: turn.roomName, role: "speaker",
        tokenTtlSeconds: 6, tokenExpiresAt: new Date().toISOString() };
    }
  });
  const result = await service.renew({
    groupId: "group-id", turnId: "turn-id", leaseId: "lease-id", authenticatedUser: user
  });
  assert.equal(result.token, "refreshed");
  assert.equal(calls[0][1].leaseId, "lease-id");
  assert.equal(calls[1][1].authenticatedUser, user);
});

test("end delegates only authenticated group, turn and lease to repository", async () => {
  let received;
  const service = createGroupAudioApiService({
    pool, provisionRoom: async () => {},
    endTurn: async (_pool, input) => { received = input; return { ended: true }; },
    issueToken: async () => { throw new Error("not used"); }
  });
  const result = await service.end({
    groupId: "group-id", turnId: "turn-id", leaseId: "lease-id", authenticatedUser: user
  });
  assert.equal(result.ended, true);
  assert.deepEqual(received, {
    groupId: "group-id", turnId: "turn-id", leaseId: "lease-id", authenticatedUser: user
  });
});

test("service refuses to initialize without LiveKit dependencies", () => {
  assert.throws(() => createGroupAudioApiService({ pool }), {
    code: "livekit_room_provisioner_required"
  });
});

test("start requires a queue offer identifier before provisioning", async () => {
  let provisionCalled = false;
  const service = createGroupAudioApiService({
    pool, provisionRoom: async () => {},
    provisionTurn: async () => { provisionCalled = true; },
    issueToken: async () => ({})
  });
  await assert.rejects(
    service.start({ groupId: "group-id", idempotencyKey: "request-key", authenticatedUser: user }),
    { code: "invalid_queue_request_id" }
  );
  assert.equal(provisionCalled, false);
});
