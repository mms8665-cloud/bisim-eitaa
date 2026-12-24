import {
  enqueueGroupAudioQueueRequest,
  offerNextGroupAudioQueueRequest,
  getGroupAudioQueueRequestStatus,
  cancelGroupAudioQueueRequest,
  GroupAudioQueueError
} from "./group-audio-queue-repository.js";

function requireFunction(value, code) {
  if (typeof value !== "function") throw new GroupAudioQueueError(code);
  return value;
}

function isQueueTemporarilyBlocked(error) {
  return error instanceof GroupAudioQueueError &&
    ["floor_busy", "floor_revocation_pending"].includes(error.code);
}

/**
 * Authenticated queue application service.
 * A status poll also advances the queue when the prior turn and revocations
 * are clear; delivery of the offer still requires client polling.
 */
export function createGroupAudioQueueApiService({
  pool,
  enqueue = enqueueGroupAudioQueueRequest,
  offerNext = offerNextGroupAudioQueueRequest,
  getStatus = getGroupAudioQueueRequestStatus,
  cancel = cancelGroupAudioQueueRequest
} = {}) {
  if (!pool || typeof pool.connect !== "function") {
    throw new GroupAudioQueueError("database_not_configured");
  }
  requireFunction(enqueue, "audio_queue_repository_invalid");
  requireFunction(offerNext, "audio_queue_repository_invalid");
  requireFunction(getStatus, "audio_queue_repository_invalid");
  requireFunction(cancel, "audio_queue_repository_invalid");

  async function advance(groupId) {
    try {
      await offerNext(pool, { groupId });
      return null;
    } catch (error) {
      if (isQueueTemporarilyBlocked(error)) return error.code;
      throw error;
    }
  }

  async function snapshot(groupId, authenticatedUser) {
    // Authenticate group membership before a status poll is allowed to advance
    // or expire anyone else's FIFO offer.
    await getStatus(pool, { groupId, authenticatedUser });
    const blockedBy = await advance(groupId);
    const request = await getStatus(pool, { groupId, authenticatedUser });
    return {
      requestId: request?.request_id ?? null,
      status: request?.status ?? "not_queued",
      position: request?.position ?? null,
      offerExpiresAt: request?.offer_expires_at ?? null,
      yourTurn: request?.status === "offered",
      blockedBy
    };
  }

  return Object.freeze({
    async enqueue({ groupId, authenticatedUser }) {
      const queued = await enqueue(pool, { groupId, authenticatedUser });
      const state = await snapshot(groupId, authenticatedUser);
      return { ...state, replayed: queued.replayed === true };
    },

    async status({ groupId, authenticatedUser }) {
      return snapshot(groupId, authenticatedUser);
    },

    async cancel({ groupId, authenticatedUser }) {
      const current = await getStatus(pool, { groupId, authenticatedUser });
      let cancelled = false;
      if (current && ["queued", "offered"].includes(current.status)) {
        const result = await cancel(pool, {
          groupId, requestId: current.request_id, authenticatedUser
        });
        cancelled = result.cancelled === true;
      }
      const state = await snapshot(groupId, authenticatedUser);
      return { ...state, cancelled };
    }
  });
}
