const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export class NotificationError extends Error {
  constructor(code) {
    super(code);
    this.name = "NotificationError";
    this.code = code;
  }
}

function userId(user) {
  if (!user || typeof user.id !== "string" || !user.id.trim() || user.id.length > 128) {
    throw new NotificationError("invalid_authenticated_user");
  }
  return user.id.trim();
}

export async function listUserNotifications(pool, authenticatedUser, { limit = 50 } = {}) {
  if (!pool || typeof pool.query !== "function") throw new NotificationError("database_not_configured");
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new NotificationError("invalid_limit");
  const result = await pool.query(
    `SELECT id, kind, group_id, title, body, created_at, read_at
     FROM user_notifications
     WHERE recipient_eitaa_user_id = $1 AND available_at <= NOW()
     ORDER BY created_at DESC, id DESC
     LIMIT $2`,
    [userId(authenticatedUser), limit]
  );
  return result.rows.map(row => ({
    id: row.id,
    kind: row.kind,
    groupId: row.group_id,
    title: row.title,
    body: row.body,
    createdAt: row.created_at,
    readAt: row.read_at
  }));
}

export async function markUserNotificationRead(pool, authenticatedUser, notificationId) {
  if (!pool || typeof pool.query !== "function") throw new NotificationError("database_not_configured");
  if (typeof notificationId !== "string" || !UUID_PATTERN.test(notificationId)) {
    throw new NotificationError("invalid_notification_id");
  }
  const result = await pool.query(
    `UPDATE user_notifications
     SET read_at = COALESCE(read_at, NOW())
     WHERE id = $1 AND recipient_eitaa_user_id = $2
     RETURNING id, read_at`,
    [notificationId, userId(authenticatedUser)]
  );
  if (!result.rows[0]) return null;
  return { id: result.rows[0].id, readAt: result.rows[0].read_at };
}
