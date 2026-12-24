import test from "node:test";
import assert from "node:assert/strict";
import { GroupAudioTurnError } from "./group-audio-turn-repository.js";
import { provisionAndActivateGroupAudioTurn } from "./group-audio-turn-service.js";

const turn = {
  groupId: "123e4567-e89b-42d3-a456-426614174000",
  turnId: "223e4567-e89b-42d3-a456-426614174000",
  leaseId: "323e4567-e89b-42d3-a456-426614174000",
  roomName: "bisim-turn-523e4567-e89b-42d3-a456-426614174000",
  participantIdentity: "bisim-623e4567-e89b-42d3-a456-426614174000",
  expiresAt: "2026-12-24T10:00:12.000Z",
  state: "creating",
  replayed: false
};
const input = {
  groupId: turn.groupId,
  idempotencyKey: "423e4567-e89b-42d3-a456-426614174000",
  authenticatedUser: { id: "authenticated-speaker" }
};
const activated = {
  turn_id: turn.turnId,
  room_name: turn.roomName,
  participant_identity: turn.participantIdentity,
  state: "active"
};

function dependencies({ created = turn, provisioned, activation = activated } = {}) {
  const calls = { create: 0, provision: [], activate: [] };
  return {
    calls,
    createTurn: async (pool, request) => {
      calls.create++;
      assert.equal(pool, "pool");
      assert.equal(request, input);
      return created;
    },
    provisionRoom: async value => {
      calls.provision.push(value);
      return provisioned ?? {
        provisioned: true, status: "created",
        turnId: turn.turnId, roomName: turn.roomName
      };
    },
    activateTurn: async (pool, value) => {
      calls.activate.push({ pool, value });
      return activation;
    },
    now: () => Date.parse("2026-12-24T10:00:00.000Z")
  };
}

test("creates exact room and activates only the matching turn", async () => {
  const deps = dependencies();
  const result = await provisionAndActivateGroupAudioTurn("pool", input, deps);
  assert.equal(result.state, "active");
  assert.equal(result.provisionStatus, "created");
  assert.deepEqual(deps.calls.provision, [{
    turnId: turn.turnId, roomName: turn.roomName
  }]);
  assert.equal(deps.calls.activate.length, 1);
  assert.deepEqual(deps.calls.activate[0], {
    pool: "pool",
    value: {
      groupId: turn.groupId, turnId: turn.turnId, leaseId: turn.leaseId,
      authenticatedUser: input.authenticatedUser
    }
  });
});

test("same-key retry recovers an already-created exact room after process interruption", async () => {
  const replayedTurn = { ...turn, replayed: true };
  const deps = dependencies({
    created: replayedTurn,
    provisioned: {
      provisioned: true, status: "recovered",
      turnId: turn.turnId, roomName: turn.roomName
    }
  });
  const result = await provisionAndActivateGroupAudioTurn("pool", input, deps);
  assert.equal(result.replayed, true);
  assert.equal(result.provisionStatus, "recovered");
  assert.equal(deps.calls.create, 1);
  assert.equal(deps.calls.provision.length, 1);
  assert.equal(deps.calls.activate.length, 1);
});

test("expired creating turn fails closed without provisioning or activation", async () => {
  const deps = dependencies({
    created: { ...turn, expiresAt: "2026-12-24T09:59:59.000Z" }
  });
  await assert.rejects(
    provisionAndActivateGroupAudioTurn("pool", input, deps),
    error => error instanceof GroupAudioTurnError && error.code === "turn_lease_expired"
  );
  assert.equal(deps.calls.provision.length, 0);
  assert.equal(deps.calls.activate.length, 0);
});

test("terminal or unknown turn states cannot provision a room", async () => {
  const deps = dependencies({ created: { ...turn, state: "failed" } });
  await assert.rejects(
    provisionAndActivateGroupAudioTurn("pool", input, deps),
    error => error instanceof GroupAudioTurnError && error.code === "turn_not_provisionable"
  );
  assert.equal(deps.calls.provision.length, 0);
  assert.equal(deps.calls.activate.length, 0);
});

test("mismatched room read-back cannot activate the turn", async () => {
  const deps = dependencies({
    provisioned: {
      provisioned: true, status: "recovered",
      turnId: turn.turnId, roomName: "bisim-turn-wrong"
    }
  });
  await assert.rejects(
    provisionAndActivateGroupAudioTurn("pool", input, deps),
    error => error instanceof GroupAudioTurnError && error.code === "livekit_room_provisioning_unconfirmed"
  );
  assert.equal(deps.calls.activate.length, 0);
});

test("ambiguous provisioning failure never activates the turn", async () => {
  const deps = dependencies();
  deps.provisionRoom = async () => {
    deps.calls.provision.push({ turnId: turn.turnId, roomName: turn.roomName });
    throw new Error("provisioning_unconfirmed");
  };
  await assert.rejects(provisionAndActivateGroupAudioTurn("pool", input, deps), /provisioning_unconfirmed/);
  assert.equal(deps.calls.activate.length, 0);
});

test("active idempotent replay does not provision or reactivate", async () => {
  const activeTurn = { ...turn, state: "active", speakerParticipantState: "active", replayed: true };
  const deps = dependencies({ created: activeTurn });
  const result = await provisionAndActivateGroupAudioTurn("pool", input, deps);
  assert.equal(result.state, "active");
  assert.equal(deps.calls.provision.length, 0);
  assert.equal(deps.calls.activate.length, 0);
});

test("active idempotent replay fails closed when the lease has expired", async () => {
  const activeTurn = {
    ...turn, state: "active", speakerParticipantState: "active",
    expiresAt: "2026-12-24T09:59:59.000Z", replayed: true
  };
  const deps = dependencies({ created: activeTurn });
  await assert.rejects(
    provisionAndActivateGroupAudioTurn("pool", input, deps),
    error => error instanceof GroupAudioTurnError && error.code === "turn_lease_expired"
  );
  assert.equal(deps.calls.provision.length, 0);
  assert.equal(deps.calls.activate.length, 0);
});

test("active idempotent replay fails closed when speaker is no longer active", async () => {
  const activeTurn = { ...turn, state: "active", speakerParticipantState: "revoking", replayed: true };
  const deps = dependencies({ created: activeTurn });
  await assert.rejects(
    provisionAndActivateGroupAudioTurn("pool", input, deps),
    error => error instanceof GroupAudioTurnError && error.code === "speaker_participant_not_active"
  );
  assert.equal(deps.calls.provision.length, 0);
  assert.equal(deps.calls.activate.length, 0);
});

test("missing provisioner is rejected before creating a turn", async () => {
  let createCalled = false;
  await assert.rejects(
    provisionAndActivateGroupAudioTurn("pool", input, {
      createTurn: async () => { createCalled = true; }
    }),
    error => error instanceof GroupAudioTurnError && error.code === "livekit_room_provisioner_required"
  );
  assert.equal(createCalled, false);
});
