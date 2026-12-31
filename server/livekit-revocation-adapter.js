import { RoomServiceClient } from "livekit-server-sdk";

const DEFAULT_REQUEST_TIMEOUT_SECONDS = 8;

function requiredString(value, code) {
  if (typeof value !== "string" || value.trim() === "") throw new Error(code);
  return value.trim();
}

function revocationNotVerified() {
  const error = new Error("livekit_revocation_not_verified");
  error.code = "livekit_revocation_not_verified";
  return error;
}

/**
 * Force-disconnects the exact participant and verifies that it is absent.
 *
 * This is stronger than muting publication, but it is not token revocation on
 * self-hosted LiveKit: a participant may reconnect with an otherwise-valid
 * token. LiveKit Cloud documents additional token revocation behavior; do not
 * assume that behavior on a self-hosted server.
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

  if (typeof client?.removeParticipant !== "function" || typeof client?.listParticipants !== "function")
    throw new Error("livekit_room_service_invalid");

  return async ({ roomName, participantIdentity }) => {
    const room = requiredString(roomName, "livekit_room_required");
    const identity = requiredString(participantIdentity, "livekit_participant_identity_required");

    let removalError;
    try {
      await client.removeParticipant(room, identity);
    } catch (error) {
      // A participant may have disconnected before this job was processed.
      // Read-back decides whether the desired state has nevertheless been met.
      removalError = error;
    }

    const participants = await client.listParticipants(room);
    if (!Array.isArray(participants)) throw revocationNotVerified();
    if (participants.some(participant => participant?.identity === identity)) {
      if (removalError) throw removalError;
      throw revocationNotVerified();
    }

    return { confirmed: true, disconnected: true };
  };
}
