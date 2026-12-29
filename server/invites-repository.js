import crypto from "node:crypto";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export class GroupInviteError extends Error {
  constructor(code, message = code) {
    super(message);
    this.name = "GroupInviteError";
    this.code = code;
  }
}

function normalizeUser(user) {
  if (!user || typeof user !== "object" ||
      typeof user.id !== "string" || !user.id.trim() || user.id.trim().length > 128) {
    throw new GroupInviteError("invalid_authenticated_user");
  }
  return { id: user.id.trim() };
}

function normalizeGroupId(groupId) {
  if (typeof groupId !== "string" || !UUID_PATTERN.test(groupId)) {
    throw new GroupInviteError("invalid_group_id");
  }
  return groupId;
}

function normalizeTargetId(targetId, actorId) {
  if (typeof targetId !== "string" ||
      !targetId.trim() || targetId.trim().length > 128) {
    throw new GroupInviteError("invalid_invited_user_id");
  }
  const normalized = targetId.trim();
  if (normalized === actorId) {
    throw new GroupInviteError("cannot_invite_self");
  }
  return normalized;
}

function hashToken(token) {
  return crypto.createHash("sha256").update(token, "utf8").digest("hex");
}

async function rollbackQuietly(client) {
  try {
    await client.query("ROLLBACK");
  } catch {
    // Preserve the original failure.
  }
}

/**
 * Creates a seven-day, single-use invitation bound to one Eitaa account.
 * The raw token is returned once; only its SHA-256 hash is stored.
 * Only active group owners and deputies may issue invitations.
 */
export async function createGroupInvite(pool, input, options = {}) {
  if (!pool || typeof pool.connect !== "function") {
    throw new GroupInviteError("database_not_configured");
  }

  const actor = normalizeUser(input?.authenticatedUser);
  const groupId = normalizeGroupId(input?.groupId);
  const invitedUserId = normalizeTargetId(input?.invitedEitaaUserId, actor.id);
  const tokenFactory = options.tokenFactory || (() => crypto.randomBytes(32).toString("base64url"));
  const token = tokenFactory();

  if (typeof token !== "string" || !TOKEN_PATTERN.test(token)) {
    throw new GroupInviteError("invalid_generated_token");
  }

  const tokenHash = hashToken(token);
  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    const groupResult = await client.query(
      `SELECT id, status, (expires_at <= NOW()) AS expired
       FROM groups
       WHERE id = $1
       FOR UPDATE`,
      [groupId]
    );
    const group = groupResult.rows[0];
    if (!group) throw new GroupInviteError("group_not_found");
    if (group.status !== "active") throw new GroupInviteError("group_not_active");
    if (group.expired) throw new GroupInviteError("group_expired");

    const actorResult = await client.query(
      `SELECT role, status
       FROM group_memberships
       WHERE group_id = $1 AND eitaa_user_id = $2
       FOR UPDATE`,
      [groupId, actor.id]
    );
    const actorMembership = actorResult.rows[0];
    if (!actorMembership || actorMembership.status !== "active" ||
        !["owner", "deputy"].includes(actorMembership.role)) {
      throw new GroupInviteError("invite_permission_denied");
    }

    const targetResult = await client.query(
      `SELECT status
       FROM group_memberships
       WHERE group_id = $1 AND eitaa_user_id = $2
       FOR UPDATE`,
      [groupId, invitedUserId]
    );
    const targetMembership = targetResult.rows[0];
    if (targetMembership?.status === "banned") {
      throw new GroupInviteError("member_banned");
    }
    if (targetMembership?.status === "active") {
      throw new GroupInviteError("already_member");
    }

    // A replacement invitation invalidates all earlier unused links for this target.
    await client.query(
      `DELETE FROM group_invites
       WHERE group_id = $1
         AND invited_eitaa_user_id = $2
         AND used_at IS NULL`,
      [groupId, invitedUserId]
    );

    const inserted = await client.query(
      `INSERT INTO group_invites
         (id, group_id, token_hash, invited_eitaa_user_id, created_by, expires_at)
       VALUES ($1, $2, $3, $4, $5, NOW() + INTERVAL '7 days')
       RETURNING id, expires_at`,
      [crypto.randomUUID(), groupId, tokenHash, invitedUserId, actor.id]
    );

    await client.query(
      `INSERT INTO group_audit_log (group_id, actor_eitaa_user_id, event_type, details)
       VALUES ($1, $2, 'invite_created', $3::jsonb)`,
      [groupId, actor.id, JSON.stringify({ invitedEitaaUserId: invitedUserId })]
    );

    await client.query("COMMIT");
    return {
      id: inserted.rows[0].id,
      token,
      invitedEitaaUserId: invitedUserId,
      expiresAt: inserted.rows[0].expires_at
    };
  } catch (error) {
    await rollbackQuietly(client);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Accepts an invitation only for the Eitaa account to which it was issued.
 * Group rows are locked before invitation rows so all group-membership changes
 * can follow a consistent lock order and enforce the capacity limit.
 */
export async function acceptGroupInvite(pool, input, options = {}) {
  if (!pool || typeof pool.connect !== "function" || typeof pool.query !== "function") {
    throw new GroupInviteError("database_not_configured");
  }

  const user = normalizeUser(input?.authenticatedUser);
  const token = input?.token;
  if (typeof token !== "string" || !TOKEN_PATTERN.test(token)) {
    throw new GroupInviteError("invalid_invite_token");
  }

  const tokenHash = hashToken(token);
  const lookup = await pool.query(
    "SELECT group_id FROM group_invites WHERE token_hash = $1 LIMIT 1",
    [tokenHash]
  );
  const groupId = lookup.rows[0]?.group_id;
  if (!groupId) throw new GroupInviteError("invite_not_found");

  const client = await pool.connect();
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();

  try {
    await client.query("BEGIN");

    const groupResult = await client.query(
      `SELECT id, name, status, max_members, (expires_at <= NOW()) AS expired
       FROM groups
       WHERE id = $1
       FOR UPDATE`,
      [groupId]
    );
    const group = groupResult.rows[0];
    if (!group || group.status !== "active") {
      throw new GroupInviteError("group_not_active");
    }
    if (group.expired) throw new GroupInviteError("group_expired");

    const inviteResult = await client.query(
      `SELECT id, group_id, invited_eitaa_user_id, expires_at, used_at
       FROM group_invites
       WHERE token_hash = $1 AND group_id = $2
       FOR UPDATE`,
      [tokenHash, groupId]
    );
    const invite = inviteResult.rows[0];
    if (!invite) throw new GroupInviteError("invite_not_found");
    if (invite.used_at) throw new GroupInviteError("invite_already_used");
    if (new Date(invite.expires_at).getTime() <= nowMs) {
      throw new GroupInviteError("invite_expired");
    }
    if (invite.invited_eitaa_user_id !== user.id) {
      throw new GroupInviteError("invite_wrong_account");
    }

    const membershipResult = await client.query(
      `SELECT status
       FROM group_memberships
       WHERE group_id = $1 AND eitaa_user_id = $2
       FOR UPDATE`,
      [groupId, user.id]
    );
    const membership = membershipResult.rows[0];
    if (membership?.status === "banned") {
      throw new GroupInviteError("member_banned");
    }
    if (membership?.status === "active") {
      throw new GroupInviteError("already_member");
    }

    const countResult = await client.query(
      `SELECT COUNT(*)::int AS active_count
       FROM group_memberships
       WHERE group_id = $1 AND status = 'active'`,
      [groupId]
    );
    if (countResult.rows[0].active_count >= group.max_members) {
      throw new GroupInviteError("group_full");
    }

    await client.query("DELETE FROM group_audio_floors WHERE group_id = $1 AND holder_eitaa_user_id = $2", [groupId, user.id]);
    await client.query(
      `INSERT INTO group_memberships
         (group_id, eitaa_user_id, role, status)
       VALUES ($1, $2, 'member', 'active')
       ON CONFLICT (group_id, eitaa_user_id) DO UPDATE
       SET role = 'member', status = 'active',
           joined_at = NOW(), updated_at = NOW()
       WHERE group_memberships.status IN ('left', 'removed')`,
      [groupId, user.id]
    );

    await client.query(
      "UPDATE group_invites SET used_at = NOW() WHERE id = $1 AND used_at IS NULL",
      [invite.id]
    );
    // If the user had also requested to join, the successful invite supersedes
    // that pending request so it cannot remain in the manager's review queue.
    await client.query(
      `UPDATE group_membership_requests
       SET status = 'approved', decided_by = $3, decided_at = NOW()
       WHERE group_id = $1 AND eitaa_user_id = $2 AND status = 'pending'`,
      [groupId, user.id, user.id]
    );
    await client.query(
      `INSERT INTO group_audit_log (group_id, actor_eitaa_user_id, event_type, details)
       VALUES ($1, $2, 'invite_accepted', $3::jsonb)`,
      [groupId, user.id, JSON.stringify({ inviteId: invite.id })]
    );

    await client.query("COMMIT");
    return {
      groupId: group.id,
      groupName: group.name,
      role: "member",
      joined: true
    };
  } catch (error) {
    await rollbackQuietly(client);
    throw error;
  } finally {
    client.release();
  }
}
