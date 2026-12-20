export class AccountDeletionError extends Error {
  constructor(code, message = code) {
    super(message);
    this.name = "AccountDeletionError";
    this.code = code;
  }
}

function authenticatedId(user) {
  if (!user || typeof user.id !== "string" ||
      !user.id.trim() || user.id.length > 128) {
    throw new AccountDeletionError("invalid_authenticated_user");
  }
  return user.id.trim();
}

/**
 * Permanently deletes the authenticated account and its owned groups.
 * The caller must pass the user resolved from a verified server-side session.
 */
export async function deleteAccountAndOwnedGroups(pool, authenticatedUser) {
  if (!pool || typeof pool.connect !== "function") {
    throw new AccountDeletionError("database_not_configured");
  }
  const userId = authenticatedId(authenticatedUser);
  const client = await pool.connect();

  try {
    await client.query("BEGIN");
    const locked = await client.query(
      "SELECT eitaa_user_id FROM users WHERE eitaa_user_id = $1 FOR UPDATE",
      [userId]
    );
    if (locked.rowCount === 0) {
      await client.query("ROLLBACK");
      return { deleted: false };
    }

    // Owned groups (including suspended groups) and their group-scoped data go first.
    await client.query("DELETE FROM groups WHERE owner_id = $1", [userId]);

    // Remove this account's records from groups that belong to other people.
    await client.query("DELETE FROM group_memberships WHERE eitaa_user_id = $1", [userId]);
    await client.query("DELETE FROM group_invites WHERE invited_eitaa_user_id = $1", [userId]);
    await client.query("DELETE FROM group_membership_requests WHERE eitaa_user_id = $1", [userId]);

    // Keep historical records while removing the deleted account's identity.
    await client.query(
      "UPDATE group_membership_requests SET decided_by = NULL WHERE decided_by = $1",
      [userId]
    );
    await client.query(
      `UPDATE group_audit_log
       SET details = details
         - CASE WHEN details->>'targetEitaaUserId' = $1
                THEN ARRAY['targetEitaaUserId']::text[] ELSE ARRAY[]::text[] END
         - CASE WHEN details->>'invitedEitaaUserId' = $1
                THEN ARRAY['invitedEitaaUserId']::text[] ELSE ARRAY[]::text[] END
         - CASE WHEN details->>'memberEitaaUserId' = $1
                THEN ARRAY['memberEitaaUserId']::text[] ELSE ARRAY[]::text[] END
       WHERE jsonb_typeof(details) = 'object'
         AND (
           details->>'targetEitaaUserId' = $1 OR
           details->>'invitedEitaaUserId' = $1 OR
           details->>'memberEitaaUserId' = $1
         )`,
      [userId]
    );
    await client.query(
      "UPDATE group_audit_log SET actor_eitaa_user_id = NULL WHERE actor_eitaa_user_id = $1",
      [userId]
    );

    const removed = await client.query(
      "DELETE FROM users WHERE eitaa_user_id = $1 RETURNING eitaa_user_id",
      [userId]
    );
    if (removed.rowCount !== 1) {
      throw new AccountDeletionError("account_deletion_incomplete");
    }

    await client.query("COMMIT");
    return { deleted: true };
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch {}
    throw error;
  } finally {
    client.release();
  }
}
