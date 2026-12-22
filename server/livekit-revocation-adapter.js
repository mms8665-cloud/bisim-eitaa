import { RoomServiceClient } from "livekit-server-sdk";

const DEFAULT_REQUEST_TIMEOUT_SECONDS = 8;

function requiredString(value, code) {
  if (typeof value !== "string" || value.trim() === "") throw new Error(code);
  return value.trim();
}

function isVerifiedNonPublisher(participant) {
  return participant?.permission?.canPublish === false
    && participant?.permission?.canPublishData === false
    && participant?.permission?.canSubscribe === true
    && participant?.isPublisher === false
    && Array.isArray(participant.tracks)
    && participant.tracks.length === 0;
}

/**
 * Creates the LiveKit adapter used by the durable revocation worker.
 *
 * This verifies the connected participant's current server-side state only.
 * Self-hosted token refresh/reconnect behavior still requires an integration
 * test against the exact LiveKit server release before production use.
 */
export function createLiveKitRevocationAdapter({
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
      throw new Error("livekit_url_invalid");
    }
    if (!["https:", "http:"].includes(parsedHost.protocol)) throw new Error("livekit_url_invalid");

    const normalizedKey = requiredString(apiKey, "livekit_api_key_required");
    const normalizedSecret = requiredString(apiSecret, "livekit_api_secret_required");
    if (!Number.isInteger(requestTimeoutSeconds) || requestTimeoutSeconds < 1 || requestTimeoutSeconds > 60)
      throw new Error("livekit_request_timeout_invalid");
    if (typeof clientFactory !== "function") throw new Error("livekit_client_factory_invalid");

    client = clientFactory(normalizedHost, normalizedKey, normalizedSecret, {
      requestTimeout: requestTimeoutSeconds
    });
  }

  if (typeof client?.updateParticipant !== "function" || typeof client?.getParticipant !== "function")
    throw new Error("livekit_room_service_invalid");

  return async ({ roomName, participantIdentity }) => {
    const room = requiredString(roomName, "livekit_room_required");
    const identity = requiredString(participantIdentity, "livekit_participant_identity_required");

    await client.updateParticipant(room, identity, {
      permission: {
        canPublish: false,
        canPublishData: false,
        canSubscribe: true
      }
    });

    const observed = await client.getParticipant(room, identity);
    if (!isVerifiedNonPublisher(observed)) {
      const error = new Error("livekit_revocation_not_verified");
      error.code = "livekit_revocation_not_verified";
      throw error;
    }

    return { confirmed: true };
  };
}
