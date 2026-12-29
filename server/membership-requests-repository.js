import crypto from "node:crypto";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MEMBERSHIP_REQUEST_PAGE_SIZE = 50;
const MAX_MEMBERSHIP_REQUEST_OFFSET = 100_000;

export class MembershipRequestError extends Error {
  constructor(code, message = code) {
    super(message);
    this.name = "MembershipRequestError";
    this.code = code;
  }
}

function normalizeUser(user) {
  if (!user || typeof user !== "object" ||
      typeof user.id !== "string" || !user.id.trim() || user.id.trim().length > 128) {
    throw new MembershipRequestError("invalid_authenticated_user");
  }
  return { id: user.id.trim() };
}

function normalizeUuid(value, code) {
  if (typeof value !== "string" || !UUID_PATTERN.test(value)) {
    throw new MembershipRequestError(code);
  }
  return value;
}

async function rollbackQuietly(client) {
  try {
    await client.query("ROLLBACK");
  } catch {
    // Preserve the original failure.
  }
}

async function lockActiveGroup(client, groupId) {
  const result = await client.query(
    `SELECT id, name, status, visibility, max_members,
            (expires_at <= NOW()) AS expired
     FROM groups
     WHERE id = $1
     FOR UPDATE`,
    [groupId]
  );
  const group = result.rows[0];
  if (!group) throw new MembershipRequestError("group_not_found");
  if (group.status !== "active") throw new MembershipRequestError("group_not_active");
  if (group.expired) throw new MembershipRequestError("group_expired");
  return group;
}

async function requireGroupManager(client, groupId, actorId) {
  const result = await client.query(
    `SELECT role, status
     FROM group_memberships
     WHERE group_id = $1 AND eitaa_user_id = $2
     FOR UPDATE`,
    [groupId, actorId]
  );
  const membership = result.rows[0];
  if (!membership || membership.status !== "active" ||
      !["owner", "deputy"].includes(membership.role)) {
    throw new MembershipRequestError("request_permission_denied");
  }
}

/**
 * Creates or returns the pending request for the signed-in Eitaa account.
 * Private groups are invitation-only; public and approval groups require review.
 */
export async function createMembershipRequest(pool, input) {
  if (!pool || typeof pool.connect !== "function") {
    throw new MembershipRequestError("database_not_configured");
  }

  const user = normalizeUser(input?.authenticatedUser);
  const groupId = normalizeUuid(input?.groupId, "invalid_group_id");
  const client = await pool.connect();

  try {
    await client.query("BEGIN");
    const group = await lockActiveGroup(client, groupId);
    if (!["approval", "public"].includes(group.visibility)) {
      throw new MembershipRequestError("group_not_open_for_requests");
    }

    const memberResult = await client.query(
      `SELECT status
       FROM group_memberships
       WHERE group_id = $1 AND eitaa_user_id = $2
       FOR UPDATE`,
      [groupId, user.id]
    );
    const member = memberResult.rows[0];
    if (member?.status === "banned") {
      throw new MembershipRequestError("member_banned");
    }
    if (member?.status === "active") {
      throw new MembershipRequestError("already_member");
    }

    const pendingResult = await client.query(
      `SELECT id, status, requested_at
       FROM group_membership_requests
       WHERE group_id = $1 AND eitaa_user_id = $2 AND status = 'pending'
       FOR UPDATE`,
      [groupId, user.id]
    );
    if (pendingResult.rows[0]) {
      await client.query("COMMIT");
      return {
        id: pendingResult.rows[0].id,
        groupId,
        status: "pending",
        requestedAt: pendingResult.rows[0].requested_at,
        alreadyPending: true
      };
    }

    const inserted = await client.query(
      `INSERT INTO group_membership_requests (id, group_id, eitaa_user_id)
       VALUES ($1, $2, $3)
       RETURNING id, status, requested_at`,
      [crypto.randomUUID(), groupId, user.id]
    );
    await client.query(
      `INSERT INTO group_audit_log (group_id, actor_eitaa_user_id, event_type, details)
       VALUES ($1, $2, 'membership_request_created', $3::jsonb)`,
      [groupId, user.id, JSON.stringify({ requestId: inserted.rows[0].id })]
    );
    await client.query("COMMIT");

    return {
      id: inserted.rows[0].id,
      groupId,
      status: inserted.rows[0].status,
      requestedAt: inserted.rows[0].requested_at,
      alreadyPending: false
    };
  } catch (error) {
    await rollbackQuietly(client);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Lists pending requests only for an active owner or deputy.
 */
export async function listPendingMembershipRequests(pool, input) {
  if (!pool || typeof pool.connect !== "function") {
    throw new MembershipRequestError("database_not_configured");
  }

  const actor = normalizeUser(input?.authenticatedUser);
  const groupId = normalizeUuid(input?.groupId, "invalid_group_id");
  const offset = input?.offset ?? 0;
  if (!Number.isSafeInteger(offset) || offset < 0 ||
      offset > MAX_MEMBERSHIP_REQUEST_OFFSET) {
    throw new MembershipRequestError("invalid_membership_request_pagination");
  }
  const client = await pool.connect();

  try {
    await client.query("BEGIN");
    await lockActiveGroup(client, groupId);
    await requireGroupManager(client, groupId, actor.id);

    const result = await client.query(
      `SELECT r.id, r.eitaa_user_id, u.first_name, u.username, r.requested_at
       FROM group_membership_requests r
       JOIN users u ON u.eitaa_user_id = r.eitaa_user_id
       WHERE r.group_id = $1 AND r.status = 'pending'
       ORDER BY r.requested_at ASC, r.id ASC
       LIMIT $2 OFFSET $3`,
      [groupId, MEMBERSHIP_REQUEST_PAGE_SIZE + 1, offset]
    );
    await client.query("COMMIT");

    const hasMore = result.rows.length > MEMBERSHIP_REQUEST_PAGE_SIZE;
    const requests = result.rows.slice(0, MEMBERSHIP_REQUEST_PAGE_SIZE).map((row) => ({
      id: row.id,
      eitaaUserId: row.eitaa_user_id,
      firstName: row.first_name,
      username: row.username,
      requestedAt: row.requested_at
    }));
    return {
      requests,
      nextOffset: hasMore ? offset + MEMBERSHIP_REQUEST_PAGE_SIZE : null
    };
  } catch (error) {
    await rollbackQuietly(client);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Owner/deputy decision. Approval adds the applicant as a normal member,
 * atomically checks group capacity, and records the decision in the audit log.
 */
export async function decideMembershipRequest(pool, input) {
  if (!pool || typeof pool.connect !== "function") {
    throw new MembershipRequestError("database_not_configured");
  }

  const actor = normalizeUser(input?.authenticatedUser);
  const groupId = normalizeUuid(input?.groupId, "invalid_group_id");
  const requestId = normalizeUuid(input?.requestId, "invalid_request_id");
  const decision = input?.decision;
  if (!["approve", "reject"].includes(decision)) {
    throw new MembershipRequestError("invalid_request_decision");
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const group = await lockActiveGroup(client, groupId);
    await requireGroupManager(client, groupId, actor.id);

    const requestResult = await client.query(
      `SELECT id, eitaa_user_id, status
       FROM group_membership_requests
       WHERE id = $1 AND group_id = $2
       FOR UPDATE`,
      [requestId, groupId]
    );
    const request = requestResult.rows[0];
    if (!request) throw new MembershipRequestError("request_not_found");
    if (request.status !== "pending") {
      throw new MembershipRequestError("request_already_decided");
    }

    let memberAdded = false;
    if (decision === "approve") {
      const memberResult = await client.query(
        `SELECT status
         FROM group_memberships
         WHERE group_id = $1 AND eitaa_user_id = $2
         FOR UPDATE`,
        [groupId, request.eitaa_user_id]
      );
      const member = memberResult.rows[0];
      if (member?.status === "banned") {
        throw new MembershipRequestError("member_banned");
      }

      if (member?.status !== "active") {
        const countResult = await client.query(
          `SELECT COUNT(*)::int AS active_count
           FROM group_memberships
           WHERE group_id = $1 AND status = 'active'`,
          [groupId]
        );
        if (countResult.rows[0].active_count >= group.max_members) {
          throw new MembershipRequestError("group_full");
        }

        await client.query("DELETE FROM group_audio_floors WHERE group_id = $1 AND holder_eitaa_user_id = $2", [groupId, request.eitaa_user_id]);
        await client.query(
          `INSERT INTO group_memberships
             (group_id, eitaa_user_id, role, status)
           VALUES ($1, $2, 'member', 'active')
           ON CONFLICT (group_id, eitaa_user_id) DO UPDATE
           SET role = 'member', status = 'active',
               joined_at = NOW(), updated_at = NOW()
           WHERE group_memberships.status IN ('left', 'removed')`,
          [groupId, request.eitaa_user_id]
        );
        memberAdded = true;
      }
    }

    const status = decision === "approve" ? "approved" : "rejected";
    await client.query(
      `UPDATE group_membership_requests
       SET status = $2, decided_by = $3, decided_at = NOW()
       WHERE id = $1 AND status = 'pending'`,
      [requestId, status, actor.id]
    );
    await client.query(
      `INSERT INTO group_audit_log (group_id, actor_eitaa_user_id, event_type, details)
       VALUES ($1, $2, $3, $4::jsonb)`,
      [
        groupId,
        actor.id,
        decision === "approve" ? "membership_request_approved" : "membership_request_rejected",
        JSON.stringify({ requestId, memberEitaaUserId: request.eitaa_user_id, memberAdded })
      ]
    );
    await client.query("COMMIT");

    return {
      requestId,
      groupId,
      eitaaUserId: request.eitaa_user_id,
      status,
      memberAdded
    };
  } catch (error) {
    await rollbackQuietly(client);
    throw error;
  } finally {
    client.release();
  }
}
