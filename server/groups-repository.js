import crypto from "node:crypto";
import { validateGroupCreation, GROUP_LIMITS } from "./groups.js";

export class GroupPersistenceError extends Error {
  constructor(code, message = code) {
    super(message);
    this.name = "GroupPersistenceError";
    this.code = code;
  }
}

function normalizeUser(user) {
  if (!user || typeof user !== "object" ||
      typeof user.id !== "string" || !user.id.trim() || user.id.length > 128) {
    throw new GroupPersistenceError("invalid_authenticated_user");
  }
  return {
    id: user.id.trim(),
    firstName: typeof user.firstName === "string" ? user.firstName.slice(0, 128) : "",
    username: typeof user.username === "string" ? user.username.slice(0, 64) : null
  };
}

/**
 * Finds the single group originally created by this authenticated account.
 * The creator identity MUST come from a verified server-side session.
 */
export async function findGroupCreatedByUser(pool, authenticatedUser) {
  if (!pool || typeof pool.query !== "function") {
    throw new GroupPersistenceError("database_not_configured");
  }

  const user = normalizeUser(authenticatedUser);
  const result = await pool.query(
    `SELECT id, name, category, visibility, created_by, owner_id,
            max_members, status, created_at
     FROM groups
     WHERE created_by = $1
     LIMIT 1`,
    [user.id]
  );
  const row = result.rows[0];
  if (!row) return null;

  return {
    id: row.id,
    name: row.name,
    category: row.category,
    visibility: row.visibility,
    createdBy: row.created_by,
    ownerId: row.owner_id,
    maxMembers: row.max_members,
    status: row.status,
    createdAt: row.created_at
  };
}

async function rollbackQuietly(client) {
  try {
    await client.query("ROLLBACK");
  } catch {
    // Preserve the original failure; the pool will discard broken clients if needed.
  }
}

/**
 * Creates a group and its owner membership atomically.
 * The caller MUST pass the identity from a verified server-side Eitaa session,
 * never an ID supplied independently by the browser.
 */
export async function createGroupInDatabase(pool, input) {
  if (!pool || typeof pool.connect !== "function") {
    throw new GroupPersistenceError("database_not_configured");
  }

  const user = normalizeUser(input?.authenticatedUser);
  const validation = validateGroupCreation({
    ownerId: user.id,
    name: input?.name,
    category: input?.category,
    visibility: input?.visibility
  });
  if (!validation.valid) throw new GroupPersistenceError(validation.error);

  const client = await pool.connect();
  const groupId = crypto.randomUUID();

  try {
    await client.query("BEGIN");
    await client.query(
      `INSERT INTO users (eitaa_user_id, first_name, username)
       VALUES ($1, $2, $3)
       ON CONFLICT (eitaa_user_id) DO UPDATE
       SET first_name = EXCLUDED.first_name,
           username = EXCLUDED.username,
           updated_at = NOW()`,
      [user.id, user.firstName, user.username]
    );

    const inserted = await client.query(
      `INSERT INTO groups
         (id, name, category, visibility, created_by, owner_id, max_members, status)
       VALUES ($1, $2, $3, $4, $5, $5, $6, 'active')
       RETURNING id, name, category, visibility, created_by, owner_id,
                 max_members, status, created_at`,
      [
        groupId,
        validation.value.name,
        validation.value.category,
        validation.value.visibility,
        user.id,
        GROUP_LIMITS.membersPerGroup
      ]
    );

    await client.query(
      `INSERT INTO group_memberships
         (group_id, eitaa_user_id, role, status)
       VALUES ($1, $2, 'owner', 'active')`,
      [groupId, user.id]
    );

    await client.query("COMMIT");
    const row = inserted.rows[0];
    return {
      id: row.id,
      name: row.name,
      category: row.category,
      visibility: row.visibility,
      createdBy: row.created_by,
      ownerId: row.owner_id,
      maxMembers: row.max_members,
      status: row.status,
      createdAt: row.created_at
    };
  } catch (error) {
    await rollbackQuietly(client);
    if (error?.code === "23505" && error?.constraint === "groups_created_by_key") {
      throw new GroupPersistenceError("group_creation_limit_reached");
    }
    throw error;
  } finally {
    client.release();
  }
}
