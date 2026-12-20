/**
 * Retention cleanup for non-audit authentication records.
 * Expired/revoked sessions and consumed/expired invitations are retained for
 * 30 days by default, then removed. Audit log rows are intentionally untouched.
 *
 * This function is deliberately callable by a future scheduler; it does not
 * start timers or run automatically inside every API instance.
 */
export async function cleanupExpiredData(pool, { retentionDays = 30 } = {}) {
  if (!pool || typeof pool.query !== "function") {
    throw new TypeError("database_not_configured");
  }
  if (!Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > 3650) {
    throw new TypeError("invalid_retention_days");
  }

  const sessions = await pool.query(
    `DELETE FROM user_sessions
     WHERE (expires_at < NOW() - make_interval(days => $1))
        OR (revoked_at IS NOT NULL
            AND revoked_at < NOW() - make_interval(days => $1))`,
    [retentionDays]
  );

  const invitations = await pool.query(
    `DELETE FROM group_invites
     WHERE (used_at IS NOT NULL
            AND used_at < NOW() - make_interval(days => $1))
        OR (used_at IS NULL
            AND expires_at < NOW() - make_interval(days => $1))`,
    [retentionDays]
  );

  return {
    deletedSessions: sessions.rowCount ?? 0,
    deletedInvitations: invitations.rowCount ?? 0,
    retentionDays
  };
}
