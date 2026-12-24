import { RoomServiceClient } from "livekit-server-sdk";

const DEFAULT_REQUEST_TIMEOUT_SECONDS = 8;
const ROOM_EMPTY_TIMEOUT_SECONDS = 300;
const ROOM_DEPARTURE_TIMEOUT_SECONDS = 20;
export const BISIM_AUDIO_ROOM_MAX_PARTICIPANTS = 20;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ROOM_NAME_PATTERN = /^bisim-turn-[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function fail(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

function requiredString(value, code) {
  if (typeof value !== "string" || value.trim() === "") throw fail(code);
  return value.trim();
}

function expectedMetadata(turnId) {
  return JSON.stringify({ purpose: "bisim-eitaa-ptt-turn", turnId });
}

function roomMatches(room, expected) {
  return room?.name === expected.roomName
    && room?.maxParticipants === BISIM_AUDIO_ROOM_MAX_PARTICIPANTS
    && room?.emptyTimeout === ROOM_EMPTY_TIMEOUT_SECONDS
    && room?.metadata === expected.metadata;
}

function validateProvisioningInput(input) {
  const turnId = requiredString(input?.turnId, "invalid_turn_id");
  const roomName = requiredString(input?.roomName, "invalid_room_name");
  if (!UUID_PATTERN.test(turnId) || !ROOM_NAME_PATTERN.test(roomName)) {
    throw fail("invalid_turn_room_binding");
  }
  return { turnId, roomName, metadata: expectedMetadata(turnId) };
}

/**
 * Creates a provisioner for backend-generated, permanent per-turn room names.
 *
 * It never deletes or reuses a room. If CreateRoom has an ambiguous outcome,
 * it reads back that exact room and accepts it only when every expected
 * binding/configuration field matches. It does not activate the DB turn or
 * issue participant tokens.
 */
export function createLiveKitTurnRoomProvisioner({
  roomService,
  host = process.env.LIVEKIT_URL,
  apiKey = process.env.LIVEKIT_API_KEY,
  apiSecret = process.env.LIVEKIT_API_SECRET,
  requestTimeoutSeconds = DEFAULT_REQUEST_TIMEOUT_SECONDS,
  clientFactory = (url, key, secret, options) =>
    new RoomServiceClient(url, key, secret, options)
} = {}) {
  let client = roomService;

  if (!client) {
    const normalizedHost = requiredString(host, "livekit_url_required");
    let parsedHost;
    try {
      parsedHost = new URL(normalizedHost);
    } catch {
      throw fail("livekit_url_invalid");
    }
    if (!["https:", "http:"].includes(parsedHost.protocol)) {
      throw fail("livekit_url_invalid");
    }

    const normalizedKey = requiredString(apiKey, "livekit_api_key_required");
    const normalizedSecret = requiredString(apiSecret, "livekit_api_secret_required");
    if (!Number.isInteger(requestTimeoutSeconds)
      || requestTimeoutSeconds < 1 || requestTimeoutSeconds > 60) {
      throw fail("livekit_request_timeout_invalid");
    }
    if (typeof clientFactory !== "function") throw fail("livekit_client_factory_invalid");

    client = clientFactory(normalizedHost, normalizedKey, normalizedSecret, {
      requestTimeout: requestTimeoutSeconds
    });
  }

  if (typeof client?.createRoom !== "function" || typeof client?.listRooms !== "function") {
    throw fail("livekit_room_service_invalid");
  }

  return async (input) => {
    const expected = validateProvisioningInput(input);
    const options = {
      name: expected.roomName,
      emptyTimeout: ROOM_EMPTY_TIMEOUT_SECONDS,
      departureTimeout: ROOM_DEPARTURE_TIMEOUT_SECONDS,
      maxParticipants: BISIM_AUDIO_ROOM_MAX_PARTICIPANTS,
      metadata: expected.metadata
    };

    try {
      const created = await client.createRoom(options);
      if (roomMatches(created, expected)) {
        return {
          provisioned: true,
          status: "created",
          turnId: expected.turnId,
          roomName: expected.roomName,
          maxParticipants: BISIM_AUDIO_ROOM_MAX_PARTICIPANTS
        };
      }
    } catch {
      // The request may have reached LiveKit even if the response was lost.
    }

    let existing;
    try {
      existing = await client.listRooms([expected.roomName]);
    } catch {
      throw fail("livekit_room_provisioning_unconfirmed");
    }

    if (!Array.isArray(existing)) {
      throw fail("livekit_room_provisioning_unconfirmed");
    }
    const exactRooms = existing.filter(room => room?.name === expected.roomName);
    if (exactRooms.length === 0) {
      throw fail("livekit_room_provisioning_unconfirmed");
    }
    if (exactRooms.length !== 1 || !roomMatches(exactRooms[0], expected)) {
      throw fail("livekit_room_identity_conflict");
    }

    return {
      provisioned: true,
      status: "recovered",
      turnId: expected.turnId,
      roomName: expected.roomName,
      maxParticipants: BISIM_AUDIO_ROOM_MAX_PARTICIPANTS
    };
  };
}
