import crypto from "node:crypto";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const GROUP_AUDIO_QUEUE_OFFER_SECONDS = 2;

export class GroupAudioQueueError extends Error {
  constructor(code) {
    super(code);
    this.name = "GroupAudioQueueError";
    this.code = code;
  }
}

function uuid(value, code) {
  if (typeof value !== "string" || !UUID_PATTERN.test(value)) {
    throw new GroupAudioQueueError(code);
  }
  return value;
}

function userId(user) {
  if (!user || typeof user.id !== "string" || !user.id.trim() || user.id.trim().length > 128) {
    throw new GroupAudioQueueError("invalid_authenticated_user");
  }
  return user.id.trim();
}

function validatePool(pool) {
  if (!pool || typeof pool.connect !== "function") {
    throw new GroupAudioQueueError("database_not_configured");
  }
}

async function rollback(client) {
  try { await client.query("ROLLBACK"); } catch {}
}

async function lockGroupAndMember(client, groupId, actorId) {
  const group = await client.query(
    "SELECT id, status, (expires_at <= NOW()) AS expired FROM groups WHERE id = $1 FOR UPDATE", [groupId]
  );
  if (!group.rows[0]) throw new GroupAudioQueueError("group_not_found");
  if (group.rows[0].status !== "active") throw new GroupAudioQueueError("group_not_active");
  if (group.rows[0].expired) throw new GroupAudioQueueError("group_expired");
  const member = await client.query(
    "SELECT status FROM group_memberships WHERE group_id = $1 AND eitaa_user_id = $2 FOR UPDATE",
    [groupId, actorId]
  );
  if (member.rows[0]?.status !== "active") {
    throw new GroupAudioQueueError("actor_not_active_member");
  }
}

async function assertQueueCanAdvance(client, groupId) {
  const openTurn = await client.query(
    "SELECT 1 FROM group_audio_turns WHERE group_id = $1 AND state IN ('creating', 'active', 'ending') LIMIT 1",
    [groupId]
  );
  if (openTurn.rows.length) throw new GroupAudioQueueError("floor_busy");
  const pendingRevocation = await client.query(
    "SELECT 1 FROM group_audio_revocation_outbox WHERE group_id = $1 AND state <> 'completed' LIMIT 1",
    [groupId]
  );
  if (pendingRevocation.rows.length) throw new GroupAudioQueueError("floor_revocation_pending");
}

/** Adds an authenticated member to the durable FIFO queue, idempotently per active request. */
export async function enqueueGroupAudioQueueRequest(pool, input) {
  validatePool(pool);
  const groupId = uuid(input?.groupId, "invalid_group_id");
  const actorId = userId(input?.authenticatedUser);
  const requestId = crypto.randomUUID();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await lockGroupAndMember(client, groupId, actorId);
    const existing = await client.query(
      `SELECT request_id, queue_position, status, offered_at, offer_expires_at
       FROM group_audio_queue_requests
       WHERE group_id = $1 AND requester_eitaa_user_id = $2
         AND status IN ('queued', 'offered', 'accepted', 'consumed')
       FOR UPDATE`,
      [groupId, actorId]
    );
    if (existing.rows[0]) {
      await client.query("COMMIT");
      return { ...existing.rows[0], replayed: true };
    }
    const inserted = await client.query(
      `INSERT INTO group_audio_queue_requests
        (request_id, group_id, requester_eitaa_user_id, status)
       VALUES ($1, $2, $3, 'queued')
       RETURNING request_id, queue_position, status, offered_at, offer_expires_at`,
      [requestId, groupId, actorId]
    );
    await client.query("COMMIT");
    return { ...inserted.rows[0], replayed: false };
  } catch (error) {
    await rollback(client);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Offers the next FIFO request only when the previous turn and all durable
 * LiveKit revocations are complete. The offer window is exactly two seconds.
 */
export async function offerNextGroupAudioQueueRequest(pool, input) {
  validatePool(pool);
  const groupId = uuid(input?.groupId, "invalid_group_id");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const group = await client.query(
      "SELECT id, status, (expires_at <= NOW()) AS expired FROM groups WHERE id = $1 FOR UPDATE", [groupId]
    );
    if (!group.rows[0]) throw new GroupAudioQueueError("group_not_found");
    if (group.rows[0].status !== "active") throw new GroupAudioQueueError("group_not_active");
    if (group.rows[0].expired) throw new GroupAudioQueueError("group_expired");

    await client.query(
      `UPDATE group_audio_queue_requests
       SET status = 'expired', offered_at = NULL, offer_expires_at = NULL, updated_at = NOW()
       WHERE group_id = $1 AND status = 'offered' AND offer_expires_at <= NOW()`,
      [groupId]
    );
    // Expired leases must be removed through the database trigger so their
    // exact LiveKit participants enter the durable revocation outbox. The
    // queue remains blocked until that revocation is confirmed complete.
    await client.query(
      "DELETE FROM group_audio_floors WHERE group_id = $1 AND expires_at <= NOW()",
      [groupId]
    );
    await assertQueueCanAdvance(client, groupId);

    const activeOffer = await client.query(
      `SELECT request_id, requester_eitaa_user_id, queue_position, status,
              offered_at, offer_expires_at
       FROM group_audio_queue_requests
       WHERE group_id = $1 AND status IN ('offered', 'accepted')
       LIMIT 1 FOR UPDATE`,
      [groupId]
    );
    if (activeOffer.rows[0]) {
      await client.query("COMMIT");
      return { ...activeOffer.rows[0], alreadyOffered: true };
    }

    const next = await client.query(
      `SELECT request_id
       FROM group_audio_queue_requests
       WHERE group_id = $1 AND status = 'queued'
       ORDER BY queue_position ASC
       LIMIT 1 FOR UPDATE SKIP LOCKED`,
      [groupId]
    );
    if (!next.rows[0]) {
      await client.query("COMMIT");
      return null;
    }
    const offered = await client.query(
      `UPDATE group_audio_queue_requests
       SET status = 'offered', offered_at = NOW(),
           offer_expires_at = NOW() + make_interval(secs => $2),
           updated_at = NOW()
       WHERE request_id = $1 AND status = 'queued'
       RETURNING request_id, requester_eitaa_user_id, queue_position, status,
                 offered_at, offer_expires_at`,
      [next.rows[0].request_id, GROUP_AUDIO_QUEUE_OFFER_SECONDS]
    );
    if (!offered.rows[0]) throw new GroupAudioQueueError("queue_offer_race");
    await client.query("COMMIT");
    return { ...offered.rows[0], alreadyOffered: false };
  } catch (error) {
    await rollback(client);
    throw error;
  } finally {
    client.release();
  }
}

/** Returns only the authenticated member's own queue state and FIFO position. */
export async function getGroupAudioQueueRequestStatus(pool, input) {
  validatePool(pool);
  const groupId = uuid(input?.groupId, "invalid_group_id");
  const actorId = userId(input?.authenticatedUser);
  const result = await pool.query(
    `SELECT q.request_id, q.status, q.offer_expires_at, q.created_at,
            CASE
              WHEN q.status = 'queued' THEN (
                SELECT COUNT(*)::integer + 1
                FROM group_audio_queue_requests ahead
                WHERE ahead.group_id = q.group_id
                  AND ahead.status IN ('queued', 'offered', 'accepted', 'consumed')
                  AND ahead.queue_position < q.queue_position
              )
              ELSE NULL
            END AS position
     FROM group_audio_queue_requests q
     JOIN groups g ON g.id = q.group_id
     JOIN group_memberships m
       ON m.group_id = q.group_id AND m.eitaa_user_id = q.requester_eitaa_user_id
     WHERE q.group_id = $1 AND q.requester_eitaa_user_id = $2
       AND g.status = 'active' AND g.expires_at > NOW() AND m.status = 'active'
     ORDER BY q.queue_position DESC
     LIMIT 1`,
    [groupId, actorId]
  );
  if (!result.rows[0]) {
    const membership = await pool.query(
      `SELECT g.status AS group_status, (g.expires_at <= NOW()) AS group_expired, m.status AS member_status
       FROM groups g
       LEFT JOIN group_memberships m
         ON m.group_id = g.id AND m.eitaa_user_id = $2
       WHERE g.id = $1`,
      [groupId, actorId]
    );
    if (!membership.rows[0]) throw new GroupAudioQueueError("group_not_found");
    if (membership.rows[0].group_status !== "active") {
      throw new GroupAudioQueueError("group_not_active");
    }
    if (membership.rows[0].group_expired) throw new GroupAudioQueueError("group_expired");
    if (membership.rows[0].member_status !== "active") {
      throw new GroupAudioQueueError("actor_not_active_member");
    }
    return null;
  }
  return result.rows[0];
}

/** Allows a member to withdraw only their own request before acceptance. */
export async function cancelGroupAudioQueueRequest(pool, input) {
  validatePool(pool);
  const groupId = uuid(input?.groupId, "invalid_group_id");
  const requestId = uuid(input?.requestId, "invalid_request_id");
  const actorId = userId(input?.authenticatedUser);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await lockGroupAndMember(client, groupId, actorId);
    const result = await client.query(
    `UPDATE group_audio_queue_requests
     SET status = 'cancelled', offered_at = NULL, offer_expires_at = NULL, updated_at = NOW()
     WHERE request_id = $1 AND group_id = $2
       AND requester_eitaa_user_id = $3
       AND status IN ('queued', 'offered')
     RETURNING request_id, status`,
    [requestId, groupId, actorId]
  );
    await client.query("COMMIT");
    return { cancelled: Boolean(result.rows[0]), request: result.rows[0] ?? null };
  } catch (error) {
    await rollback(client);
    throw error;
  } finally {
    client.release();
  }
}
