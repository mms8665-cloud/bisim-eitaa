import {
  createGroupAudioTurn,
  activateGroupAudioTurn,
  GroupAudioTurnError
} from "./group-audio-turn-repository.js";

/**
 * Coordinates the idempotent database request, exact LiveKit room
 * provisioning, and guarded database activation.
 *
 * Retrying the same idempotency key after a process crash returns the
 * original creating turn. The room provisioner then either confirms the
 * existing exact room or creates it, after which activation rechecks the
 * authoritative lease and speaker membership in PostgreSQL.
 *
 * This function does not issue LiveKit tokens and is not an HTTP route.
 */
export async function provisionAndActivateGroupAudioTurn(
  pool,
  input,
  {
    provisionRoom,
    createTurn = createGroupAudioTurn,
    activateTurn = activateGroupAudioTurn,
    now = Date.now,
    minimumLeaseRemainingMs = 1000
  } = {}
) {
  if (typeof provisionRoom !== "function") {
    throw new GroupAudioTurnError("livekit_room_provisioner_required");
  }
  if (typeof createTurn !== "function" || typeof activateTurn !== "function") {
    throw new GroupAudioTurnError("audio_turn_repository_invalid");
  }
  if (typeof now !== "function"
    || !Number.isInteger(minimumLeaseRemainingMs)
    || minimumLeaseRemainingMs < 0
    || minimumLeaseRemainingMs > 10000) {
    throw new GroupAudioTurnError("audio_turn_recovery_options_invalid");
  }

  const turn = await createTurn(pool, input);
  if (turn?.state === "active") {
    // An idempotent replay is usable only while the authoritative lease and
    // speaker registry row are still active. A stale turn must fail closed.
    const expiresAt = Date.parse(turn.expiresAt);
    if (!Number.isFinite(expiresAt)
      || expiresAt <= now() + minimumLeaseRemainingMs) {
      throw new GroupAudioTurnError("turn_lease_expired");
    }
    if (turn.speakerParticipantState !== "active") {
      throw new GroupAudioTurnError("speaker_participant_not_active");
    }
    return turn;
  }
  if (turn?.state !== "creating") {
    throw new GroupAudioTurnError("turn_not_provisionable");
  }

  const expiresAt = Date.parse(turn.expiresAt);
  if (!Number.isFinite(expiresAt)
    || expiresAt <= now() + minimumLeaseRemainingMs) {
    throw new GroupAudioTurnError("turn_lease_expired");
  }

  // The provisioner accepts only backend-generated turn and room identities.
  // Its read-back path makes this safe to repeat after an ambiguous response.
  const provisioned = await provisionRoom({
    turnId: turn.turnId,
    roomName: turn.roomName
  });
  if (provisioned?.provisioned !== true
    || provisioned.turnId !== turn.turnId
    || provisioned.roomName !== turn.roomName) {
    throw new GroupAudioTurnError("livekit_room_provisioning_unconfirmed");
  }

  // This is the final authoritative check: group/member status, speaker
  // registry state, exact floor binding, and lease expiry are checked again.
  const activated = await activateTurn(pool, {
    groupId: turn.groupId ?? input?.groupId,
    turnId: turn.turnId,
    leaseId: turn.leaseId,
    authenticatedUser: input?.authenticatedUser
  });
  if (activated?.state !== "active"
    || activated.room_name !== turn.roomName
    || activated.participant_identity !== turn.participantIdentity) {
    throw new GroupAudioTurnError("turn_activation_unconfirmed");
  }

  return {
    ...turn,
    ...activated,
    state: "active",
    provisionStatus: provisioned.status
  };
}
