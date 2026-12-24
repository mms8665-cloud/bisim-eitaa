import {
  createGroupAudioTurn,
  renewGroupAudioTurn,
  endGroupAudioTurn,
  registerGroupAudioTurnListener,
  GroupAudioTurnError
} from "./group-audio-turn-repository.js";
import { provisionAndActivateGroupAudioTurn } from "./group-audio-turn-service.js";
import { LiveKitTokenIssuerError } from "./livekit-token-issuer.js";

function requireFunction(value, code) {
  if (typeof value !== "function") throw new GroupAudioTurnError(code);
  return value;
}

/**
 * Authenticated application service for PTT turns.
 * The caller must pass the user returned by findSessionUser; no user,
 * participant identity, role, or room name is accepted from request data.
 */
export function createGroupAudioApiService({
  pool,
  provisionRoom,
  issueToken,
  createTurn = createGroupAudioTurn,
  renewTurn = renewGroupAudioTurn,
  endTurn = endGroupAudioTurn,
  registerListener = registerGroupAudioTurnListener,
  provisionTurn = provisionAndActivateGroupAudioTurn
} = {}) {
  if (!pool || typeof pool.connect !== "function") {
    throw new GroupAudioTurnError("database_not_configured");
  }
  requireFunction(provisionRoom, "livekit_room_provisioner_required");
  requireFunction(issueToken, "livekit_token_issuer_required");
  requireFunction(createTurn, "audio_turn_repository_invalid");
  requireFunction(renewTurn, "audio_turn_repository_invalid");
  requireFunction(endTurn, "audio_turn_repository_invalid");
  requireFunction(registerListener, "audio_turn_repository_invalid");
  requireFunction(provisionTurn, "audio_turn_service_invalid");

  async function tokenFor(groupId, turnId, authenticatedUser) {
    return issueToken(pool, { groupId, turnId, authenticatedUser });
  }

  return Object.freeze({
    async start({ groupId, idempotencyKey, queueRequestId, authenticatedUser }) {
      if (typeof queueRequestId !== "string" || !queueRequestId.trim()) {
        throw new GroupAudioTurnError("invalid_queue_request_id");
      }
      const turn = await provisionTurn(pool, {
        groupId, idempotencyKey, queueRequestId, authenticatedUser
      }, { provisionRoom, createTurn });
      const issued = await tokenFor(groupId, turn.turnId, authenticatedUser);
      if (issued.role !== "speaker" || issued.roomName !== turn.roomName) {
        throw new LiveKitTokenIssuerError("audio_speaker_token_binding_mismatch");
      }
      return {
        turnId: turn.turnId,
        leaseId: turn.leaseId,
        roomName: issued.roomName,
        role: issued.role,
        token: issued.token,
        tokenTtlSeconds: issued.tokenTtlSeconds,
        tokenExpiresAt: issued.tokenExpiresAt,
        replayed: turn.replayed === true
      };
    },

    async listen({ groupId, turnId, authenticatedUser }) {
      const participant = await registerListener(pool, {
        groupId, turnId, authenticatedUser
      });
      const issued = await tokenFor(groupId, turnId, authenticatedUser);
      if (issued.role !== "listener" || issued.roomName !== participant.room_name) {
        throw new LiveKitTokenIssuerError("audio_listener_token_binding_mismatch");
      }
      return {
        turnId,
        roomName: issued.roomName,
        role: issued.role,
        token: issued.token,
        tokenTtlSeconds: issued.tokenTtlSeconds,
        tokenExpiresAt: issued.tokenExpiresAt,
        replayed: participant.replayed === true
      };
    },

    async renew({ groupId, turnId, leaseId, authenticatedUser }) {
      const renewed = await renewTurn(pool, { groupId, turnId, leaseId, authenticatedUser });
      const issued = await tokenFor(groupId, turnId, authenticatedUser);
      if (issued.role !== "speaker" || issued.roomName !== renewed.roomName) {
        throw new LiveKitTokenIssuerError("audio_speaker_token_binding_mismatch");
      }
      return {
        turnId,
        leaseId,
        roomName: issued.roomName,
        role: issued.role,
        token: issued.token,
        tokenTtlSeconds: issued.tokenTtlSeconds,
        tokenExpiresAt: issued.tokenExpiresAt
      };
    },

    async end({ groupId, turnId, leaseId, authenticatedUser }) {
      return endTurn(pool, { groupId, turnId, leaseId, authenticatedUser });
    }
  });
}
