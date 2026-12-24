import test from "node:test";
import assert from "node:assert/strict";
import {
  createLiveKitTurnRoomProvisioner,
  BISIM_AUDIO_ROOM_MAX_PARTICIPANTS
} from "./livekit-turn-room-provisioner.js";

const TURN_ID = "223e4567-e89b-42d3-a456-426614174000";
const ROOM_NAME = "bisim-turn-323e4567-e89b-42d3-a456-426614174000";
const METADATA = JSON.stringify({ purpose: "bisim-eitaa-ptt-turn", turnId: TURN_ID });

function room(overrides = {}) {
  return {
    name: ROOM_NAME,
    maxParticipants: 20,
    emptyTimeout: 300,
    metadata: METADATA,
    ...overrides
  };
}

function service({ created = room(), createError, listed = [room()], listError } = {}) {
  const calls = [];
  return {
    calls,
    client: {
      async createRoom(options) {
        calls.push({ method: "createRoom", options });
        if (createError) throw createError;
        return created;
      },
      async listRooms(names) {
        calls.push({ method: "listRooms", names });
        if (listError) throw listError;
        return listed;
      }
    }
  };
}

test("creates a room bound to the exact turn with the free-group capacity", async () => {
  const mock = service();
  const provision = createLiveKitTurnRoomProvisioner({ roomService: mock.client });
  const result = await provision({ turnId: TURN_ID, roomName: ROOM_NAME });

  assert.deepEqual(result, {
    provisioned: true,
    status: "created",
    turnId: TURN_ID,
    roomName: ROOM_NAME,
    maxParticipants: 20
  });
  assert.equal(BISIM_AUDIO_ROOM_MAX_PARTICIPANTS, 20);
  assert.deepEqual(mock.calls[0].options, {
    name: ROOM_NAME,
    emptyTimeout: 300,
    departureTimeout: 20,
    maxParticipants: 20,
    metadata: METADATA
  });
  assert.equal(mock.calls.some(call => call.method === "listRooms"), false);
});

test("recovers an ambiguous create response only after exact room read-back", async () => {
  const mock = service({ createError: new Error("simulated timeout") });
  const provision = createLiveKitTurnRoomProvisioner({ roomService: mock.client });
  const result = await provision({ turnId: TURN_ID, roomName: ROOM_NAME });

  assert.equal(result.status, "recovered");
  assert.deepEqual(mock.calls[1], { method: "listRooms", names: [ROOM_NAME] });
});

test("does not accept an existing room with a different turn binding or capacity", async () => {
  const mock = service({
    createError: new Error("ambiguous"),
    listed: [room({ metadata: JSON.stringify({ purpose: "other", turnId: TURN_ID }) })]
  });
  const provision = createLiveKitTurnRoomProvisioner({ roomService: mock.client });
  await assert.rejects(
    provision({ turnId: TURN_ID, roomName: ROOM_NAME }),
    error => error.code === "livekit_room_identity_conflict"
  );
});

test("does not accept a room with a different participant limit", async () => {
  const wrongRoom = room({ maxParticipants: 50 });
  const mock = service({ created: wrongRoom, listed: [wrongRoom] });
  const provision = createLiveKitTurnRoomProvisioner({ roomService: mock.client });
  await assert.rejects(
    provision({ turnId: TURN_ID, roomName: ROOM_NAME }),
    error => error.code === "livekit_room_identity_conflict"
  );
});

test("an absent room after an ambiguous create remains unconfirmed", async () => {
  const mock = service({ createError: new Error("timeout"), listed: [] });
  const provision = createLiveKitTurnRoomProvisioner({ roomService: mock.client });
  await assert.rejects(
    provision({ turnId: TURN_ID, roomName: ROOM_NAME }),
    error => error.code === "livekit_room_provisioning_unconfirmed"
  );
});

test("a failed read-back never treats an ambiguous create as success", async () => {
  const mock = service({ createError: new Error("timeout"), listError: new Error("offline") });
  const provision = createLiveKitTurnRoomProvisioner({ roomService: mock.client });
  await assert.rejects(
    provision({ turnId: TURN_ID, roomName: ROOM_NAME }),
    error => error.code === "livekit_room_provisioning_unconfirmed"
  );
});

test("rejects malformed or mismatched turn-room inputs before network calls", async () => {
  const mock = service();
  const provision = createLiveKitTurnRoomProvisioner({ roomService: mock.client });
  await assert.rejects(
    provision({ turnId: "bad", roomName: ROOM_NAME }),
    error => error.code === "invalid_turn_room_binding"
  );
  await assert.rejects(
    provision({ turnId: TURN_ID, roomName: "some-other-room" }),
    error => error.code === "invalid_turn_room_binding"
  );
  assert.equal(mock.calls.length, 0);
});

test("requires room creation and read-back capabilities", () => {
  assert.throws(
    () => createLiveKitTurnRoomProvisioner({ roomService: { createRoom() {} } }),
    error => error.code === "livekit_room_service_invalid"
  );
});
