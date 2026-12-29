import crypto from "node:crypto";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const GROUP_AUDIO_TURN_LEASE_SECONDS = 12;
export const GROUP_AUDIO_TURN_MAX_SECONDS = 25;

export class GroupAudioTurnError extends Error {
  constructor(code) {
    super(code);
    this.name = "GroupAudioTurnError";
    this.code = code;
  }
}

function normalizeUuid(value, code) {
  if (typeof value !== "string" || !UUID_PATTERN.test(value)) {
    throw new GroupAudioTurnError(code);
  }
  return value;
}

function normalizeUser(user) {
  if (!user || typeof user.id !== "string" || !user.id.trim() || user.id.trim().length > 128) {
    throw new GroupAudioTurnError("invalid_authenticated_user");
  }
  return user.id.trim();
}

function validatePool(pool) {
  if (!pool || typeof pool.connect !== "function") {
    throw new GroupAudioTurnError("database_not_configured");
  }
}

async function rollbackQuietly(client) {
  try { await client.query("ROLLBACK"); } catch {}
}

async function lockActiveGroupAndMember(client, groupId, userId) {
  const groupResult = await client.query(
    "SELECT id, status, (expires_at <= NOW()) AS expired FROM groups WHERE id = $1 FOR UPDATE", [groupId]
  );
  const group = groupResult.rows[0];
  if (!group) throw new GroupAudioTurnError("group_not_found");
  if (group.status !== "active") throw new GroupAudioTurnError("group_not_active");
  if (group.expired) throw new GroupAudioTurnError("group_expired");

  const memberResult = await client.query(
    "SELECT status FROM group_memberships WHERE group_id = $1 AND eitaa_user_id = $2 FOR UPDATE",
    [groupId, userId]
  );
  if (memberResult.rows[0]?.status !== "active") {
    throw new GroupAudioTurnError("actor_not_active_member");
  }
}

/**
 * Creates the floor lease and its permanent, unique LiveKit turn identity in
 * one transaction. This does not create a LiveKit room or issue a token.
 */
export async function createGroupAudioTurn(pool, input) {
  validatePool(pool);
  const groupId = normalizeUuid(input?.groupId, "invalid_group_id");
  const userId = normalizeUser(input?.authenticatedUser);
  const idempotencyKey = normalizeUuid(input?.idempotencyKey, "invalid_idempotency_key");
  const queueRequestId = input?.queueRequestId == null
    ? null
    : normalizeUuid(input.queueRequestId, "invalid_queue_request_id");
  const turnId = crypto.randomUUID();
  const leaseId = crypto.randomUUID();
  const roomName = `bisim-turn-${crypto.randomUUID()}`;
  const participantIdentity = `bisim-${crypto.randomUUID()}`;
  const leaseSeconds = GROUP_AUDIO_TURN_LEASE_SECONDS;
  const client = await pool.connect();

  try {
    await client.query("BEGIN");
    // Serialize a key globally before taking the group lock. Hash collisions only
    // serialize unrelated requests; they cannot merge their identities.
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [idempotencyKey]);
    await lockActiveGroupAndMember(client, groupId, userId);

    const prior = await client.query(
      `SELECT request.group_id, request.requester_eitaa_user_id,
              turn.turn_id, turn.lease_id, turn.room_name, turn.participant_identity,
              turn.state, floor.expires_at,
              speaker.state AS speaker_participant_state
       FROM group_audio_turn_requests AS request
       JOIN group_audio_turns AS turn ON turn.turn_id = request.turn_id
       LEFT JOIN group_audio_floors AS floor ON floor.turn_id = turn.turn_id
       LEFT JOIN group_audio_turn_participants AS speaker
         ON speaker.turn_id = turn.turn_id
        AND speaker.group_id = turn.group_id
        AND speaker.lease_id = turn.lease_id
        AND speaker.member_eitaa_user_id = request.requester_eitaa_user_id
        AND speaker.participant_identity = turn.participant_identity
        AND speaker.role = 'speaker'
       WHERE request.request_key = $1
       FOR UPDATE OF request, turn`,
      [idempotencyKey]
    );
    if (prior.rows[0]) {
      const row = prior.rows[0];
      if (row.group_id !== groupId || row.requester_eitaa_user_id !== userId) {
        throw new GroupAudioTurnError("idempotency_key_conflict");
      }
      if (queueRequestId) {
        const queueReplay = await client.query(
          `SELECT turn_id, status FROM group_audio_queue_requests
           WHERE request_id = $1 AND group_id = $2 AND requester_eitaa_user_id = $3
           FOR UPDATE`,
          [queueRequestId, groupId, userId]
        );
        const queueRow = queueReplay.rows[0];
        if (!queueRow || queueRow.turn_id !== row.turn_id ||
            !["consumed", "completed"].includes(queueRow.status)) {
          throw new GroupAudioTurnError("idempotency_key_conflict");
        }
      }
      await client.query("COMMIT");
      return {
        groupId, turnId: row.turn_id, leaseId: row.lease_id,
        roomName: row.room_name, participantIdentity: row.participant_identity,
        expiresAt: row.expires_at ?? null, leaseSeconds, state: row.state,
        speakerParticipantState: row.speaker_participant_state ?? null,
        replayed: true
      };
    }

    if (queueRequestId) {
      const queued = await client.query(
        `SELECT request_id, requester_eitaa_user_id, status
         FROM group_audio_queue_requests
         WHERE request_id = $1 AND group_id = $2
         FOR UPDATE`,
        [queueRequestId, groupId]
      );
      const queueRow = queued.rows[0];
      if (!queueRow) throw new GroupAudioTurnError("queue_request_not_found");
      if (queueRow.requester_eitaa_user_id !== userId) {
        throw new GroupAudioTurnError("queue_offer_not_for_actor");
      }
      if (queueRow.status !== "offered") {
        throw new GroupAudioTurnError("queue_offer_not_active");
      }
      const accepted = await client.query(
        `UPDATE group_audio_queue_requests
         SET status = 'accepted', accepted_at = NOW(), updated_at = NOW()
         WHERE request_id = $1 AND status = 'offered' AND offer_expires_at > NOW()
         RETURNING request_id`,
        [queueRequestId]
      );
      if (!accepted.rows[0]) throw new GroupAudioTurnError("queue_offer_expired");
    }

    // Expiration is a revocation event, not permission to silently replace a
    // possibly connected publisher. The delete trigger persists its old room.
    await client.query(
      "DELETE FROM group_audio_floors WHERE group_id = $1 AND expires_at <= NOW()",
      [groupId]
    );
    const pending = await client.query(
      "SELECT 1 FROM group_audio_revocation_outbox WHERE group_id = $1 AND state <> 'completed' LIMIT 1",
      [groupId]
    );
    if (pending.rows.length) throw new GroupAudioTurnError("floor_revocation_pending");

    const openTurn = await client.query(
      "SELECT 1 FROM group_audio_turns WHERE group_id = $1 AND state IN ('creating', 'active', 'ending') LIMIT 1",
      [groupId]
    );
    if (openTurn.rows.length) throw new GroupAudioTurnError("floor_busy");

    await client.query(
      `INSERT INTO group_audio_turns
        (turn_id, group_id, lease_id, participant_identity, room_name, state)
       VALUES ($1, $2, $3, $4, $5, 'creating')`,
      [turnId, groupId, leaseId, participantIdentity, roomName]
    );
    const inserted = await client.query(
      `INSERT INTO group_audio_floors
        (group_id, holder_eitaa_user_id, lease_id, expires_at,
         livekit_participant_identity, livekit_room_name, turn_id)
       VALUES ($1, $2, $3, NOW() + make_interval(secs => $4), $5, $6, $7)
       ON CONFLICT (group_id) DO NOTHING
       RETURNING expires_at`,
      [groupId, userId, leaseId, leaseSeconds, participantIdentity, roomName, turnId]
    );
    if (!inserted.rows[0]) throw new GroupAudioTurnError("floor_busy");

    await client.query(
      `INSERT INTO group_audio_turn_participants
        (participant_id, turn_id, group_id, lease_id, room_name,
         member_eitaa_user_id, participant_identity, role)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'speaker')`,
      [crypto.randomUUID(), turnId, groupId, leaseId, roomName, userId, participantIdentity]
    );

    await client.query(
      `INSERT INTO group_audio_turn_requests
        (request_key, group_id, requester_eitaa_user_id, turn_id)
       VALUES ($1, $2, $3, $4)`,
      [idempotencyKey, groupId, userId, turnId]
    );

    if (queueRequestId) {
      const consumed = await client.query(
        `UPDATE group_audio_queue_requests
         SET status = 'consumed', turn_id = $2,
             offered_at = NULL, offer_expires_at = NULL, updated_at = NOW()
         WHERE request_id = $1 AND status = 'accepted'
         RETURNING request_id`,
        [queueRequestId, turnId]
      );
      if (!consumed.rows[0]) throw new GroupAudioTurnError("queue_offer_not_active");
    }

    await client.query("COMMIT");
    return {
      groupId, turnId, leaseId, roomName, participantIdentity,
      expiresAt: inserted.rows[0].expires_at, leaseSeconds, state: "creating", replayed: false
    };
  } catch (error) {
    await rollbackQuietly(client);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Renews the exact active speaker lease while preserving the 25-second
 * maximum turn duration measured from the original PTT request.
 */
export async function renewGroupAudioTurn(pool, input) {
  validatePool(pool);
  const groupId = normalizeUuid(input?.groupId, "invalid_group_id");
  const turnId = normalizeUuid(input?.turnId, "invalid_turn_id");
  const leaseId = normalizeUuid(input?.leaseId, "invalid_lease_id");
  const userId = normalizeUser(input?.authenticatedUser);
  const client = await pool.connect();

  try {
    await client.query("BEGIN");
    await lockActiveGroupAndMember(client, groupId, userId);
    const eligible = await client.query(
      `SELECT turn.turn_id, turn.room_name
       FROM group_audio_turns AS turn
       JOIN group_audio_floors AS floor
         ON floor.turn_id = turn.turn_id
        AND floor.group_id = turn.group_id
        AND floor.lease_id = turn.lease_id
       JOIN group_audio_turn_participants AS speaker
         ON speaker.turn_id = turn.turn_id
        AND speaker.group_id = turn.group_id
        AND speaker.lease_id = turn.lease_id
        AND speaker.room_name = turn.room_name
        AND speaker.participant_identity = turn.participant_identity
        AND speaker.member_eitaa_user_id = $4
        AND speaker.role = 'speaker'
        AND speaker.state = 'active'
       WHERE turn.turn_id = $1 AND turn.group_id = $2 AND turn.lease_id = $3
         AND turn.state = 'active'
         AND floor.holder_eitaa_user_id = $4
         AND floor.expires_at > NOW()
         AND turn.created_at + make_interval(secs => $5) > NOW()
       FOR UPDATE OF turn, floor, speaker`,
      [turnId, groupId, leaseId, userId, GROUP_AUDIO_TURN_MAX_SECONDS]
    );
    if (!eligible.rows[0]) throw new GroupAudioTurnError("turn_not_renewable");

    const renewed = await client.query(
      `UPDATE group_audio_floors AS floor
       SET expires_at = LEAST(
             NOW() + make_interval(secs => $5),
             turn.created_at + make_interval(secs => $6)
           ),
           updated_at = NOW()
       FROM group_audio_turns AS turn
       WHERE floor.group_id = $1
         AND floor.holder_eitaa_user_id = $2
         AND floor.lease_id = $3
         AND floor.turn_id = $4
         AND floor.expires_at > NOW()
         AND turn.turn_id = floor.turn_id
         AND turn.state = 'active'
         AND turn.created_at + make_interval(secs => $6) > NOW()
       RETURNING floor.expires_at`,
      [groupId, userId, leaseId, turnId,
        GROUP_AUDIO_TURN_LEASE_SECONDS, GROUP_AUDIO_TURN_MAX_SECONDS]
    );
    if (!renewed.rows[0]) throw new GroupAudioTurnError("turn_not_renewable");
    await client.query("COMMIT");
    return {
      groupId, turnId, leaseId,
      roomName: eligible.rows[0].room_name,
      expiresAt: renewed.rows[0].expires_at,
      leaseSeconds: GROUP_AUDIO_TURN_LEASE_SECONDS,
      maximumTurnSeconds: GROUP_AUDIO_TURN_MAX_SECONDS
    };
  } catch (error) {
    await rollbackQuietly(client);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Called only after the trusted server has provisioned the exact room.
 * Token issuance remains a separate, not-yet-implemented step.
 */
export async function activateGroupAudioTurn(pool, input) {
  validatePool(pool);
  const groupId = normalizeUuid(input?.groupId, "invalid_group_id");
  const turnId = normalizeUuid(input?.turnId, "invalid_turn_id");
  const leaseId = normalizeUuid(input?.leaseId, "invalid_lease_id");
  const userId = normalizeUser(input?.authenticatedUser);
  const client = await pool.connect();

  try {
    await client.query("BEGIN");
    await lockActiveGroupAndMember(client, groupId, userId);
    const speakerParticipant = await client.query(
      `SELECT participant_id
       FROM group_audio_turn_participants
       WHERE turn_id = $1 AND group_id = $2 AND lease_id = $3
         AND member_eitaa_user_id = $4 AND role = 'speaker' AND state = 'active'
       FOR UPDATE`,
      [turnId, groupId, leaseId, userId]
    );
    if (!speakerParticipant.rows[0]) throw new GroupAudioTurnError("speaker_participant_not_active");
    const result = await client.query(
      `UPDATE group_audio_turns AS turn
       SET state = 'active', activated_at = NOW(), updated_at = NOW()
       WHERE turn.turn_id = $1 AND turn.group_id = $2 AND turn.lease_id = $3
         AND turn.state = 'creating'
         AND EXISTS (
           SELECT 1 FROM group_audio_floors AS floor
           WHERE floor.group_id = turn.group_id
             AND floor.lease_id = turn.lease_id
             AND floor.holder_eitaa_user_id = $4
             AND floor.turn_id = turn.turn_id
             AND floor.expires_at > NOW()
         )
         AND EXISTS (
           SELECT 1 FROM group_audio_turn_participants AS participant
           WHERE participant.turn_id = turn.turn_id
             AND participant.group_id = turn.group_id
             AND participant.lease_id = turn.lease_id
             AND participant.room_name = turn.room_name
             AND participant.member_eitaa_user_id = $4
             AND participant.participant_identity = turn.participant_identity
             AND participant.role = 'speaker'
             AND participant.state = 'active'
         )
       RETURNING turn.turn_id, turn.room_name, turn.participant_identity`,
      [turnId, groupId, leaseId, userId]
    );
    if (!result.rows[0]) throw new GroupAudioTurnError("turn_not_activatable");
    await client.query("COMMIT");
    return { ...result.rows[0], state: "active" };
  } catch (error) {
    await rollbackQuietly(client);
    throw error;
  } finally {
    client.release();
  }
}

/** Ends a turn and deletes its floor in one transaction; DB triggers enqueue revocation. */
export async function endGroupAudioTurn(pool, input) {
  validatePool(pool);
  const groupId = normalizeUuid(input?.groupId, "invalid_group_id");
  const turnId = normalizeUuid(input?.turnId, "invalid_turn_id");
  const leaseId = normalizeUuid(input?.leaseId, "invalid_lease_id");
  const userId = normalizeUser(input?.authenticatedUser);
  const client = await pool.connect();

  try {
    await client.query("BEGIN");
    await client.query("SELECT id FROM groups WHERE id = $1 FOR UPDATE", [groupId]);
    const turnResult = await client.query(
      "SELECT state FROM group_audio_turns WHERE turn_id = $1 AND group_id = $2 AND lease_id = $3 FOR UPDATE",
      [turnId, groupId, leaseId]
    );
    const turn = turnResult.rows[0];
    if (!turn) throw new GroupAudioTurnError("turn_not_found");
    if (turn.state === "ended" || turn.state === "failed") {
      await client.query("COMMIT");
      return { groupId, turnId, ended: true, alreadyTerminal: true };
    }
    const floorResult = await client.query(
      `SELECT group_id FROM group_audio_floors
       WHERE group_id = $1 AND holder_eitaa_user_id = $2 AND lease_id = $3 AND turn_id = $4
       FOR UPDATE`,
      [groupId, userId, leaseId, turnId]
    );
    if (!floorResult.rows[0]) throw new GroupAudioTurnError("turn_floor_not_found");

    if (turn.state === "creating") {
      await client.query(
        "UPDATE group_audio_turns SET state = 'failed', ended_at = NOW(), updated_at = NOW() WHERE turn_id = $1",
        [turnId]
      );
    } else if (turn.state === "active") {
      await client.query(
        "UPDATE group_audio_turns SET state = 'ending', updated_at = NOW() WHERE turn_id = $1",
        [turnId]
      );
    }

    const deleted = await client.query(
      `DELETE FROM group_audio_floors
       WHERE group_id = $1 AND holder_eitaa_user_id = $2 AND lease_id = $3 AND turn_id = $4
       RETURNING group_id`,
      [groupId, userId, leaseId, turnId]
    );
    if (!deleted.rows[0]) throw new GroupAudioTurnError("turn_floor_not_found");
    await client.query("COMMIT");
    return { groupId, turnId, ended: true, alreadyTerminal: false };
  } catch (error) {
    await rollbackQuietly(client);
    throw error;
  } finally {
    client.release();
  }
}


/**
 * Registers an authenticated active member as a listener in the exact active
 * turn. The opaque identity is generated only by the backend and is never
 * derived from an Eitaa account identifier.
 */
export async function registerGroupAudioTurnListener(pool, input) {
  validatePool(pool);
  const groupId = normalizeUuid(input?.groupId, "invalid_group_id");
  const turnId = normalizeUuid(input?.turnId, "invalid_turn_id");
  const userId = normalizeUser(input?.authenticatedUser);
  const participantId = crypto.randomUUID();
  const participantIdentity = `bisim-${crypto.randomUUID()}`;
  const client = await pool.connect();

  try {
    await client.query("BEGIN");
    await lockActiveGroupAndMember(client, groupId, userId);
    const turn = await client.query(
      `SELECT turn_id, lease_id, room_name, state
       FROM group_audio_turns
       WHERE turn_id = $1 AND group_id = $2
       FOR UPDATE`,
      [turnId, groupId]
    );
    if (!turn.rows[0] || turn.rows[0].state !== "active") {
      throw new GroupAudioTurnError("turn_not_active");
    }
    const floor = await client.query(
      `SELECT 1 FROM group_audio_floors
       WHERE turn_id = $1 AND group_id = $2 AND lease_id = $3 AND expires_at > NOW()`,
      [turnId, groupId, turn.rows[0].lease_id]
    );
    if (!floor.rows.length) throw new GroupAudioTurnError("turn_lease_not_active");

    const inserted = await client.query(
      `INSERT INTO group_audio_turn_participants
        (participant_id, turn_id, group_id, lease_id, room_name,
         member_eitaa_user_id, participant_identity, role)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'listener')
       ON CONFLICT (turn_id, member_eitaa_user_id) DO NOTHING
       RETURNING participant_id, turn_id, room_name, participant_identity, role, state`,
      [participantId, turnId, groupId, turn.rows[0].lease_id,
        turn.rows[0].room_name, userId, participantIdentity]
    );
    let participant = inserted.rows[0];
    if (!participant) {
      const prior = await client.query(
        `SELECT participant_id, turn_id, room_name, participant_identity, role, state
         FROM group_audio_turn_participants
         WHERE turn_id = $1 AND member_eitaa_user_id = $2
         FOR UPDATE`,
        [turnId, userId]
      );
      participant = prior.rows[0];
      if (!participant || participant.state !== "active") {
        throw new GroupAudioTurnError("participant_not_active");
      }
    }
    await client.query("COMMIT");
    return { ...participant, replayed: !inserted.rows[0] };
  } catch (error) {
    await rollbackQuietly(client);
    throw error;
  } finally {
    client.release();
  }
}
