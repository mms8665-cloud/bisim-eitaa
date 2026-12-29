const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MEMBER_LIST_PAGE_SIZE = 50;
const MAX_MEMBER_LIST_OFFSET = 100_000;

function normalizeMemberListOffset(value) {
  const offset = value === undefined ? 0 : value;
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > MAX_MEMBER_LIST_OFFSET) {
    throw new MemberManagementError("invalid_member_list_pagination");
  }
  return offset;
}

export class MemberManagementError extends Error {
  constructor(code) {
    super(code);
    this.name = "MemberManagementError";
    this.code = code;
  }
}

function normalizeUser(user) {
  if (!user || typeof user.id !== "string" || !user.id.trim() || user.id.trim().length > 128) {
    throw new MemberManagementError("invalid_authenticated_user");
  }
  return user.id.trim();
}

function normalizeUuid(value, code) {
  if (typeof value !== "string" || !UUID_PATTERN.test(value)) {
    throw new MemberManagementError(code);
  }
  return value;
}

async function rollbackQuietly(client) {
  try { await client.query("ROLLBACK"); } catch {}
}

/**
 * Performs a role-aware membership action under a group row lock.
 * All membership-changing paths lock the group first, serializing capacity
 * and deputy-limit decisions and preventing privilege races.
 */
export async function manageGroupMember(pool, input) {
  if (!pool || typeof pool.connect !== "function") {
    throw new MemberManagementError("database_not_configured");
  }
  const actorId = normalizeUser(input?.authenticatedUser);
  const groupId = normalizeUuid(input?.groupId, "invalid_group_id");
  const targetId = typeof input?.targetEitaaUserId === "string"
    ? input.targetEitaaUserId.trim() : "";
  if (!targetId || targetId.length > 128) {
    throw new MemberManagementError("invalid_target_user_id");
  }
  if (targetId === actorId) throw new MemberManagementError("cannot_manage_self");

  const action = input?.action;
  const actions = ["remove", "ban", "unban", "promote_deputy", "demote_deputy", "transfer_owner"];
  if (!actions.includes(action)) throw new MemberManagementError("invalid_member_action");

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const groupResult = await client.query(
      "SELECT id, owner_id, status, (expires_at <= NOW()) AS expired FROM groups WHERE id = $1 FOR UPDATE",
      [groupId]
    );
    const group = groupResult.rows[0];
    if (!group) throw new MemberManagementError("group_not_found");
    if (group.status !== "active") throw new MemberManagementError("group_not_active");
    if (group.expired) throw new MemberManagementError("group_expired");

    const actorResult = await client.query(
      `SELECT role, status FROM group_memberships
       WHERE group_id = $1 AND eitaa_user_id = $2 FOR UPDATE`,
      [groupId, actorId]
    );
    const actor = actorResult.rows[0];
    if (!actor || actor.status !== "active") throw new MemberManagementError("actor_not_active_member");
    const isOwner = group.owner_id === actorId && actor.role === "owner";
    const isDeputy = actor.role === "deputy";
    if (!isOwner && !isDeputy) throw new MemberManagementError("member_management_permission_denied");

    const targetResult = await client.query(
      `SELECT role, status FROM group_memberships
       WHERE group_id = $1 AND eitaa_user_id = $2 FOR UPDATE`,
      [groupId, targetId]
    );
    const target = targetResult.rows[0];
    if (!target) throw new MemberManagementError("target_not_found");

    if (action === "transfer_owner") {
      if (!isOwner) throw new MemberManagementError("owner_only_action");
      if (target.status !== "active" || target.role !== "deputy") {
        throw new MemberManagementError("owner_transfer_requires_active_deputy");
      }
      const targetOwnedGroup = await client.query(
        `SELECT id FROM groups
         WHERE owner_id = $1 AND status <> 'deleted' AND id <> $2
         LIMIT 1 FOR UPDATE`,
        [targetId, groupId]
      );
      if (targetOwnedGroup.rows.length > 0) {
        throw new MemberManagementError("target_already_owns_free_group");
      }
      await client.query(
        `UPDATE group_memberships SET role = 'deputy', updated_at = NOW()
         WHERE group_id = $1 AND eitaa_user_id = $2`,
        [groupId, actorId]
      );
      await client.query(
        `UPDATE group_memberships SET role = 'owner', updated_at = NOW()
         WHERE group_id = $1 AND eitaa_user_id = $2`,
        [groupId, targetId]
      );
      await client.query(
        "UPDATE groups SET owner_id = $2, updated_at = NOW() WHERE id = $1",
        [groupId, targetId]
      );
      // Any already-created expiry reminders follow the current owner. Reset
      // read_at so the new owner sees reminders originally delivered to the
      // previous owner before the transfer.
      await client.query(
        `UPDATE user_notifications
         SET recipient_eitaa_user_id = $2, read_at = NULL
         WHERE group_id = $1 AND kind = 'group_expiry_reminder'`,
        [groupId, targetId]
      );
    } else if (action === "promote_deputy" || action === "demote_deputy") {
      if (!isOwner) throw new MemberManagementError("owner_only_action");
      if (target.status !== "active") throw new MemberManagementError("target_not_active");
      if (action === "promote_deputy") {
        if (target.role !== "member") throw new MemberManagementError("target_not_ordinary_member");
        const count = await client.query(
          `SELECT COUNT(*)::int AS deputy_count FROM group_memberships
           WHERE group_id = $1 AND status = 'active' AND role = 'deputy'`,
          [groupId]
        );
        if (count.rows[0].deputy_count >= 4) throw new MemberManagementError("deputy_limit_reached");
        await client.query(
          `UPDATE group_memberships SET role = 'deputy', updated_at = NOW()
           WHERE group_id = $1 AND eitaa_user_id = $2`,
          [groupId, targetId]
        );
      } else {
        if (target.role !== "deputy") throw new MemberManagementError("target_not_deputy");
        await client.query(
          `UPDATE group_memberships SET role = 'member', updated_at = NOW()
           WHERE group_id = $1 AND eitaa_user_id = $2`,
          [groupId, targetId]
        );
      }
    } else if (action === "unban") {
      if (!isOwner) throw new MemberManagementError("owner_only_action");
      if (target.status !== "banned") throw new MemberManagementError("target_not_banned");
      await client.query("DELETE FROM group_audio_floors WHERE group_id = $1 AND holder_eitaa_user_id = $2", [groupId, targetId]);
      await client.query(
        `UPDATE group_memberships SET status = 'removed', role = 'member', updated_at = NOW()
         WHERE group_id = $1 AND eitaa_user_id = $2`,
        [groupId, targetId]
      );
    } else {
      if (target.role === "owner" || group.owner_id === targetId) {
        throw new MemberManagementError("cannot_manage_group_owner");
      }
      if (isDeputy && target.role !== "member") {
        throw new MemberManagementError("deputy_cannot_manage_manager");
      }
      if (target.status !== "active") throw new MemberManagementError("target_not_active");
      await client.query("DELETE FROM group_audio_floors WHERE group_id = $1 AND holder_eitaa_user_id = $2", [groupId, targetId]);
      await client.query(
        `UPDATE group_memberships SET status = $3, role = 'member', updated_at = NOW()
         WHERE group_id = $1 AND eitaa_user_id = $2`,
        [groupId, targetId, action === "ban" ? "banned" : "removed"]
      );
      await client.query(
        `UPDATE group_invites SET used_at = NOW()
         WHERE group_id = $1 AND invited_eitaa_user_id = $2 AND used_at IS NULL`,
        [groupId, targetId]
      );
      await client.query(
        `UPDATE group_membership_requests
         SET status = 'rejected', decided_by = $3, decided_at = NOW()
         WHERE group_id = $1 AND eitaa_user_id = $2 AND status = 'pending'`,
        [groupId, targetId, actorId]
      );
    }

    await client.query(
      `INSERT INTO group_audit_log (group_id, actor_eitaa_user_id, event_type, details)
       VALUES ($1, $2, $3, $4::jsonb)`,
      [groupId, actorId, "member_" + action, JSON.stringify({ targetEitaaUserId: targetId })]
    );
    await client.query("COMMIT");
    return { groupId, targetEitaaUserId: targetId, action, completed: true };
  } catch (error) {
    await rollbackQuietly(client);
    if (error?.code === "23505" &&
        error?.constraint === "groups_one_non_deleted_group_per_owner_idx") {
      throw new MemberManagementError("target_already_owns_free_group");
    }
    throw error;
  } finally {
    client.release();
  }
}


/**
 * Allows an active non-owner member to leave a group.
 * The group lock serializes this with ownership transfer and other membership changes.
 */
export async function leaveGroup(pool, input) {
  if (!pool || typeof pool.connect !== "function") {
    throw new MemberManagementError("database_not_configured");
  }
  const actorId = normalizeUser(input?.authenticatedUser);
  const groupId = normalizeUuid(input?.groupId, "invalid_group_id");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const groupResult = await client.query(
      "SELECT id, owner_id, status, (expires_at <= NOW()) AS expired FROM groups WHERE id = $1 FOR UPDATE",
      [groupId]
    );
    const group = groupResult.rows[0];
    if (!group) throw new MemberManagementError("group_not_found");
    if (group.status !== "active") throw new MemberManagementError("group_not_active");
    if (group.expired) throw new MemberManagementError("group_expired");

    const actorResult = await client.query(
      `SELECT role, status FROM group_memberships
       WHERE group_id = $1 AND eitaa_user_id = $2 FOR UPDATE`,
      [groupId, actorId]
    );
    const actor = actorResult.rows[0];
    if (!actor || actor.status !== "active") {
      throw new MemberManagementError("actor_not_active_member");
    }
    if (group.owner_id === actorId || actor.role === "owner") {
      throw new MemberManagementError("owner_must_transfer_first");
    }

    await client.query("DELETE FROM group_audio_floors WHERE group_id = $1 AND holder_eitaa_user_id = $2", [groupId, actorId]);
    await client.query(
      `UPDATE group_memberships
       SET status = 'left', role = 'member', updated_at = NOW()
       WHERE group_id = $1 AND eitaa_user_id = $2 AND status = 'active'`,
      [groupId, actorId]
    );
    await client.query(
      `UPDATE group_invites SET used_at = NOW()
       WHERE group_id = $1 AND invited_eitaa_user_id = $2 AND used_at IS NULL`,
      [groupId, actorId]
    );
    await client.query(
      `UPDATE group_membership_requests
       SET status = 'rejected', decided_by = $2, decided_at = NOW()
       WHERE group_id = $1 AND eitaa_user_id = $2 AND status = 'pending'`,
      [groupId, actorId]
    );
    await client.query(
      `INSERT INTO group_audit_log (group_id, actor_eitaa_user_id, event_type, details)
       VALUES ($1, $2, 'member_left', '{}'::jsonb)`,
      [groupId, actorId]
    );
    await client.query("COMMIT");
    return { groupId, eitaaUserId: actorId, left: true };
  } catch (error) {
    await rollbackQuietly(client);
    throw error;
  } finally {
    client.release();
  }
}


/**
 * Lists removed accounts for active owners and deputies. The access decision
 * and roster read share one SQL statement to avoid authorization races.
 */
export async function listRemovedGroupMembers(pool, input) {
  if (!pool || typeof pool.query !== "function") throw new MemberManagementError("database_not_configured");
  const actorId = normalizeUser(input?.authenticatedUser);
  const groupId = normalizeUuid(input?.groupId, "invalid_group_id");
  const offset = normalizeMemberListOffset(input?.offset);
  const result = await pool.query(
    `WITH access AS (
       SELECT
         EXISTS (SELECT 1 FROM groups g WHERE g.id = $1 AND g.status = 'active' AND g.expires_at > NOW()) AS group_exists,
         EXISTS (SELECT 1 FROM groups g WHERE g.id = $1 AND g.status = 'active' AND g.expires_at <= NOW()) AS group_expired,
         EXISTS (
           SELECT 1 FROM groups g JOIN group_memberships actor ON actor.group_id = g.id
           WHERE g.id = $1 AND g.status = 'active' AND actor.eitaa_user_id = $2
             AND actor.role IN ('owner', 'deputy') AND actor.status = 'active'
         ) AS allowed
     )
     SELECT access.group_exists, access.allowed, gm.eitaa_user_id, u.first_name, u.username, gm.updated_at
     FROM access
     LEFT JOIN group_memberships gm ON access.allowed AND gm.group_id = $1 AND gm.status = 'removed'
     LEFT JOIN users u ON u.eitaa_user_id = gm.eitaa_user_id
     ORDER BY gm.updated_at DESC NULLS LAST, gm.eitaa_user_id ASC NULLS LAST
     LIMIT $3 OFFSET $4`,
    [groupId, actorId, MEMBER_LIST_PAGE_SIZE + 1, offset]
  );
  const first = result.rows[0];
  if (first?.group_expired) throw new MemberManagementError("group_expired");
  if (!first?.group_exists) throw new MemberManagementError("group_not_found");
  if (!first.allowed) throw new MemberManagementError("removed_members_permission_denied");
  const pageRows = result.rows.filter(row => row.eitaa_user_id !== null);
  const hasMore = pageRows.length > MEMBER_LIST_PAGE_SIZE;
  return {
    groupId,
    members: pageRows.slice(0, MEMBER_LIST_PAGE_SIZE).map(row => ({
      eitaaUserId: row.eitaa_user_id, firstName: row.first_name,
      username: row.username, removedAt: row.updated_at
    })),
    nextOffset: hasMore ? offset + MEMBER_LIST_PAGE_SIZE : null
  };
}

/**
 * Lists banned accounts only for the active group owner. The access decision
 * and roster read share one SQL statement to avoid authorization races.
 */

export async function listBannedGroupMembers(pool, input) {
  if (!pool || typeof pool.query !== "function") throw new MemberManagementError("database_not_configured");
  const actorId = normalizeUser(input?.authenticatedUser);
  const groupId = normalizeUuid(input?.groupId, "invalid_group_id");
  const offset = normalizeMemberListOffset(input?.offset);
  const result = await pool.query(
    `WITH access AS (
       SELECT
         EXISTS (SELECT 1 FROM groups g WHERE g.id = $1 AND g.status = 'active' AND g.expires_at > NOW()) AS group_exists,
         EXISTS (SELECT 1 FROM groups g WHERE g.id = $1 AND g.status = 'active' AND g.expires_at <= NOW()) AS group_expired,
         EXISTS (
           SELECT 1 FROM groups g JOIN group_memberships actor ON actor.group_id = g.id
           WHERE g.id = $1 AND g.owner_id = $2 AND g.status = 'active' AND g.expires_at > NOW()
             AND actor.eitaa_user_id = $2 AND actor.role = 'owner' AND actor.status = 'active'
         ) AS allowed
     )
     SELECT access.group_exists, access.allowed, gm.eitaa_user_id, u.first_name, u.username, gm.updated_at
     FROM access
     LEFT JOIN group_memberships gm ON access.allowed AND gm.group_id = $1 AND gm.status = 'banned'
     LEFT JOIN users u ON u.eitaa_user_id = gm.eitaa_user_id
     ORDER BY gm.updated_at DESC NULLS LAST, gm.eitaa_user_id ASC NULLS LAST
     LIMIT $3 OFFSET $4`,
    [groupId, actorId, MEMBER_LIST_PAGE_SIZE + 1, offset]
  );
  const first = result.rows[0];
  if (first?.group_expired) throw new MemberManagementError("group_expired");
  if (!first?.group_exists) throw new MemberManagementError("group_not_found");
  if (!first.allowed) throw new MemberManagementError("banned_members_permission_denied");
  const pageRows = result.rows.filter(row => row.eitaa_user_id !== null);
  const hasMore = pageRows.length > MEMBER_LIST_PAGE_SIZE;
  return {
    groupId,
    members: pageRows.slice(0, MEMBER_LIST_PAGE_SIZE).map(row => ({
      eitaaUserId: row.eitaa_user_id, firstName: row.first_name,
      username: row.username, bannedAt: row.updated_at
    })),
    nextOffset: hasMore ? offset + MEMBER_LIST_PAGE_SIZE : null
  };
}

