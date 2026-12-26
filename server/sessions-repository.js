import crypto from "node:crypto";

const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;

export function createSessionToken() {
  return crypto.randomBytes(32).toString("base64url");
}

export function hashSessionToken(token) {
  if (typeof token !== "string" || token.length < 40 || token.length > 128) {
    throw new TypeError("Invalid session token");
  }
  return crypto.createHash("sha256").update(token).digest("hex");
}

export async function createSessionInDatabase(pool, user) {
  if (!pool || typeof pool.connect !== "function") {
    throw new Error("database_not_configured");
  }
  if (!user || typeof user.id !== "string" || !user.id ||
      typeof user.firstName !== "string" || user.firstName.length > 128 ||
      !(user.username === null || typeof user.username === "string") ||
      (typeof user.username === "string" && user.username.length > 64)) {
    throw new TypeError("Invalid authenticated user");
  }

  const token = createSessionToken();
  const tokenHash = hashSessionToken(token);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const insertedUser = await client.query(
      `INSERT INTO users (eitaa_user_id, first_name, username, welcome_message_status)
       VALUES ($1, $2, $3, 'pending')
       ON CONFLICT (eitaa_user_id) DO NOTHING
       RETURNING eitaa_user_id`,
      [user.id, user.firstName, user.username]
    );
    const isNewUser = insertedUser.rowCount === 1;
    if (!isNewUser) {
      await client.query(
        `UPDATE users
         SET first_name = $2, username = $3, updated_at = NOW()
         WHERE eitaa_user_id = $1`,
        [user.id, user.firstName, user.username]
      );
    }
    const welcomeStatus = await client.query(
      "SELECT welcome_message_status FROM users WHERE eitaa_user_id = $1",
      [user.id]
    );
    const welcomeMessageStatus = welcomeStatus.rows[0]?.welcome_message_status || "not_eligible";
    const result = await client.query(
      `INSERT INTO user_sessions (token_hash, eitaa_user_id, expires_at)
       VALUES ($1, $2, NOW() + INTERVAL '7 days')
       RETURNING expires_at`,
      [tokenHash, user.id]
    );
    await client.query("COMMIT");
    return {
      token,
      expiresAt: result.rows[0].expires_at,
      expiresIn: SESSION_TTL_SECONDS,
      isNewUser,
      welcomeMessageStatus
    };
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch {}
    throw error;
  } finally {
    client.release();
  }
}

export async function findSessionUser(pool, token) {
  if (!pool || typeof pool.query !== "function") {
    throw new Error("database_not_configured");
  }
  const tokenHash = hashSessionToken(token);
  const result = await pool.query(
    `SELECT u.eitaa_user_id AS id, u.first_name AS "firstName",
            u.username, s.expires_at AS "expiresAt"
     FROM user_sessions s
     JOIN users u ON u.eitaa_user_id = s.eitaa_user_id
     WHERE s.token_hash = $1
       AND s.revoked_at IS NULL
       AND s.expires_at > NOW()
     LIMIT 1`,
    [tokenHash]
  );
  return result.rows[0] ?? null;
}

export async function revokeSession(pool, token) {
  if (!pool || typeof pool.query !== "function") {
    throw new Error("database_not_configured");
  }
  const tokenHash = hashSessionToken(token);
  const result = await pool.query(
    `UPDATE user_sessions
     SET revoked_at = NOW()
     WHERE token_hash = $1 AND revoked_at IS NULL
     RETURNING token_hash`,
    [tokenHash]
  );
  return result.rowCount > 0;
}

export function getBearerToken(request) {
  const value = request.headers.authorization;
  if (typeof value !== "string") return null;
  const match = /^Bearer ([A-Za-z0-9_-]{40,128})$/.exec(value);
  return match ? match[1] : null;
}
