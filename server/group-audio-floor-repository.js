import crypto from "node:crypto";
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const GROUP_AUDIO_FLOOR_LEASE_SECONDS = 12;
export class GroupAudioFloorError extends Error {
  constructor(code) { super(code); this.name = "GroupAudioFloorError"; this.code = code; }
}
function normalizeUser(user) {
  if (!user || typeof user.id !== "string" || !user.id.trim() || user.id.trim().length > 128)
    throw new GroupAudioFloorError("invalid_authenticated_user");
  return user.id.trim();
}
function normalizeUuid(value, code) {
  if (typeof value !== "string" || !UUID_PATTERN.test(value)) throw new GroupAudioFloorError(code);
  return value;
}
async function rollbackQuietly(client) { try { await client.query("ROLLBACK"); } catch {} }
async function lockActiveGroupAndMember(client, groupId, userId) {
  const groupResult = await client.query("SELECT id, status, (expires_at <= NOW()) AS expired FROM groups WHERE id = $1 FOR UPDATE", [groupId]);
  const group = groupResult.rows[0];
  if (!group) throw new GroupAudioFloorError("group_not_found");
  if (group.status !== "active") throw new GroupAudioFloorError("group_not_active");
  if (group.expired) throw new GroupAudioFloorError("group_expired");
  const memberResult = await client.query(
    `SELECT status FROM group_memberships WHERE group_id = $1 AND eitaa_user_id = $2 FOR UPDATE`,
    [groupId, userId]
  );
  if (memberResult.rows[0]?.status !== "active") throw new GroupAudioFloorError("actor_not_active_member");
}
/** Atomically acquires the group's single PTT lease. The group lock serializes API instances. */
export async function claimGroupAudioFloor(pool, input) {
  if (!pool || typeof pool.connect !== "function") throw new GroupAudioFloorError("database_not_configured");
  const userId = normalizeUser(input?.authenticatedUser);
  const groupId = normalizeUuid(input?.groupId, "invalid_group_id");
  const leaseId = crypto.randomUUID(), client = await pool.connect();
  try {
    await client.query("BEGIN");
    await lockActiveGroupAndMember(client, groupId, userId);
    await client.query("DELETE FROM group_audio_floors WHERE group_id = $1 AND expires_at <= NOW()", [groupId]);
    const pendingRevocation = await client.query(
      `SELECT 1 FROM group_audio_revocation_outbox
       WHERE group_id = $1 AND state <> 'completed'
       LIMIT 1`,
      [groupId]
    );
    if (pendingRevocation.rows.length > 0) {
      throw new GroupAudioFloorError("floor_revocation_pending");
    }
    const inserted = await client.query(
      `INSERT INTO group_audio_floors (group_id, holder_eitaa_user_id, lease_id, expires_at)
       VALUES ($1, $2, $3, NOW() + make_interval(secs => $4))
       ON CONFLICT (group_id) DO NOTHING
       RETURNING group_id, holder_eitaa_user_id, lease_id, expires_at`,
      [groupId, userId, leaseId, GROUP_AUDIO_FLOOR_LEASE_SECONDS]
    );
    if (!inserted.rows[0]) throw new GroupAudioFloorError("floor_busy");
    await client.query("COMMIT");
    return { groupId, holderEitaaUserId: userId, leaseId, expiresAt: inserted.rows[0].expires_at,
      leaseSeconds: GROUP_AUDIO_FLOOR_LEASE_SECONDS };
  } catch (error) { await rollbackQuietly(client); throw error; }
  finally { client.release(); }
}
/** Renews only the current unexpired lease owned by this active member. */
export async function renewGroupAudioFloor(pool, input) {
  if (!pool || typeof pool.connect !== "function") throw new GroupAudioFloorError("database_not_configured");
  const userId = normalizeUser(input?.authenticatedUser);
  const groupId = normalizeUuid(input?.groupId, "invalid_group_id");
  const leaseId = normalizeUuid(input?.leaseId, "invalid_lease_id"), client = await pool.connect();
  try {
    await client.query("BEGIN");
    await lockActiveGroupAndMember(client, groupId, userId);
    const result = await client.query(
      `UPDATE group_audio_floors SET expires_at = NOW() + make_interval(secs => $4), updated_at = NOW()
       WHERE group_id = $1 AND holder_eitaa_user_id = $2 AND lease_id = $3 AND expires_at > NOW()
       RETURNING expires_at`,
      [groupId, userId, leaseId, GROUP_AUDIO_FLOOR_LEASE_SECONDS]
    );
    if (!result.rows[0]) throw new GroupAudioFloorError("floor_lease_not_found");
    await client.query("COMMIT");
    return { groupId, leaseId, expiresAt: result.rows[0].expires_at, leaseSeconds: GROUP_AUDIO_FLOOR_LEASE_SECONDS };
  } catch (error) { await rollbackQuietly(client); throw error; }
  finally { client.release(); }
}
/** Lease-ID-bound release; stale clients cannot release a later holder's lease. */
export async function releaseGroupAudioFloor(pool, input) {
  if (!pool || typeof pool.connect !== "function") throw new GroupAudioFloorError("database_not_configured");
  const userId = normalizeUser(input?.authenticatedUser);
  const groupId = normalizeUuid(input?.groupId, "invalid_group_id");
  const leaseId = normalizeUuid(input?.leaseId, "invalid_lease_id"), client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT id FROM groups WHERE id = $1 FOR UPDATE", [groupId]);
    const result = await client.query(
      `DELETE FROM group_audio_floors WHERE group_id = $1 AND holder_eitaa_user_id = $2 AND lease_id = $3
       RETURNING group_id`,
      [groupId, userId, leaseId]
    );
    await client.query("COMMIT");
    return { groupId, released: result.rows.length === 1 };
  } catch (error) { await rollbackQuietly(client); throw error; }
  finally { client.release(); }
}
