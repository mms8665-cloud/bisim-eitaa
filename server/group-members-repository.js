import { GroupPersistenceError } from "./groups-repository.js";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export class GroupMembersError extends Error {
  constructor(code, message = code) {
    super(message);
    this.name = "GroupMembersError";
    this.code = code;
  }
}

function normalizeUser(user) {
  if (!user || typeof user !== "object" ||
      typeof user.id !== "string" || !user.id.trim() || user.id.trim().length > 128) {
    throw new GroupMembersError("invalid_authenticated_user");
  }
  return user.id.trim();
}

function normalizeGroupId(groupId) {
  if (typeof groupId !== "string" || !UUID_PATTERN.test(groupId)) {
    throw new GroupMembersError("invalid_group_id");
  }
  return groupId;
}

/**
 * Returns the active roster only when the caller is an active member.
 * Inactive groups and non-member accounts both return null.
 */
export async function listActiveGroupMembers(pool, input) {
  if (!pool || typeof pool.query !== "function") {
    throw new GroupMembersError("database_not_configured");
  }

  const userId = normalizeUser(input?.authenticatedUser);
  const groupId = normalizeGroupId(input?.groupId);

  const result = await pool.query(
    `WITH authorized_group AS (
       SELECT g.id, g.name, g.max_members
       FROM groups g
       JOIN group_memberships actor
         ON actor.group_id = g.id
        AND actor.eitaa_user_id = $2
        AND actor.status = 'active'
       WHERE g.id = $1 AND g.status = 'active'
     )
     SELECT ag.id AS group_id, ag.name AS group_name,
            ag.max_members, gm.eitaa_user_id, u.first_name,
            u.username, gm.role, gm.joined_at
     FROM authorized_group ag
     JOIN group_memberships gm
       ON gm.group_id = ag.id AND gm.status = 'active'
     JOIN users u ON u.eitaa_user_id = gm.eitaa_user_id
     ORDER BY CASE gm.role
       WHEN 'owner' THEN 0
       WHEN 'deputy' THEN 1
       ELSE 2
     END, gm.joined_at ASC, gm.eitaa_user_id ASC`,
    [groupId, userId]
  );

  if (result.rows.length === 0) return null;

  const first = result.rows[0];
  return {
    groupId: first.group_id,
    groupName: first.group_name,
    maxMembers: first.max_members,
    activeMembers: result.rows.length,
    members: result.rows.map((row) => ({
      eitaaUserId: row.eitaa_user_id,
      firstName: row.first_name || "",
      username: row.username || null,
      role: row.role,
      joinedAt: row.joined_at
    }))
  };
}
