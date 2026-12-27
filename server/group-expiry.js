import crypto from "node:crypto";

const DEFAULT_BATCH_SIZE = 50;

function validatePool(pool) {
  if (!pool || typeof pool.connect !== "function" || typeof pool.query !== "function") {
    throw new Error("database_not_configured");
  }
}

function validateBatchSize(batchSize) {
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 500) {
    throw new Error("invalid_batch_size");
  }
}

/**
 * Creates one durable in-app reminder for each due reminder day (3, 2, 1).
 * The current owner is resolved at delivery time. No Eitaa write permission
 * is required, and the unique event key makes repeated worker runs harmless.
 */
export async function createDueGroupExpiryReminders(pool) {
  validatePool(pool);
  const result = await pool.query(
    `WITH due_groups AS MATERIALIZED (
       SELECT id, owner_id, name, expires_at
       FROM groups
       WHERE status <> 'deleted'
         AND expires_at > NOW()
         AND expires_at <= NOW() + INTERVAL '3 days'
       FOR UPDATE
     )
     INSERT INTO user_notifications
       (id, recipient_eitaa_user_id, group_id, kind, event_key, title, body, available_at)
     SELECT gen_random_uuid(), g.owner_id, g.id, 'group_expiry_reminder',
            'group-expiry:' || g.id::text || ':day-' || reminder.days_before::text,
            'یادآوری پایان اعتبار گروه',
            'اعتبار گروه «' || g.name || '» ' || reminder.days_before::text ||
              ' روز دیگر پایان می‌یابد. پس از پایان ۴۵ روز، گروه و اطلاعات مربوط به آن حذف می‌شود.',
            NOW()
     FROM due_groups AS g
     CROSS JOIN (VALUES (3), (2), (1)) AS reminder(days_before)
     WHERE NOW() >= g.expires_at - make_interval(days => reminder.days_before)
       AND NOW() < g.expires_at - make_interval(days => reminder.days_before - 1)
     ON CONFLICT (event_key) DO NOTHING
     RETURNING id`
  );
  return result.rowCount ?? 0;
}

/**
 * Expires groups in independent transactions. Audio turn identity rows and
 * the non-cascading revocation outbox are retained; participant/member rows,
 * invites, requests, queue rows and group audit details are removed.
 */
export async function deleteExpiredGroups(pool, { batchSize = DEFAULT_BATCH_SIZE } = {}) {
  validatePool(pool);
  validateBatchSize(batchSize);
  const client = await pool.connect();
  let deleted = 0;

  try {
    await client.query("BEGIN");
    const due = await client.query(
      `SELECT id, owner_id
       FROM groups
       WHERE status <> 'deleted' AND expires_at <= NOW()
       ORDER BY expires_at, id
       FOR UPDATE SKIP LOCKED
       LIMIT $1`,
      [batchSize]
    );

    for (const group of due.rows) {
      // Remove all group-linked reminder notices as well. Keep only a generic
      // account-level expiry notice, without the deleted group's ID or name.
      await client.query(
        "DELETE FROM user_notifications WHERE group_id = $1",
        [group.id]
      );
      await client.query(
        `INSERT INTO user_notifications
           (id, recipient_eitaa_user_id, group_id, kind, event_key, title, body)
         VALUES ($1, $2, NULL, 'group_expired', $3,
                 'گروه حذف شد',
                 'مهلت ۴۵ روزه یک گروه به پایان رسید؛ گروه و اطلاعات مربوط به آن حذف شد.')`,
        [crypto.randomUUID(), group.owner_id, 'group-expired-notice:' + crypto.randomUUID()]
      );

      // Close turns first. Database triggers enqueue durable revocations for
      // every active speaker/listener before member rows are cascaded away.
      await client.query(
        `UPDATE group_audio_turns
         SET state = CASE WHEN state = 'creating' THEN 'failed' ELSE 'ending' END,
             ended_at = CASE WHEN state = 'creating' THEN NOW() ELSE ended_at END,
             updated_at = NOW()
         WHERE group_id = $1 AND state IN ('creating', 'active')`,
        [group.id]
      );
      await client.query(
        `UPDATE group_audio_turns
         SET state = 'ended', ended_at = NOW(), updated_at = NOW()
         WHERE group_id = $1 AND state = 'ending'`,
        [group.id]
      );

      // Do not retain group audit payloads or actor identities after expiry.
      await client.query("DELETE FROM group_audit_log WHERE group_id = $1", [group.id]);
      const removed = await client.query(
        "DELETE FROM groups WHERE id = $1 AND expires_at <= NOW() RETURNING id",
        [group.id]
      );
      if (removed.rowCount === 1) deleted += 1;
    }

    await client.query("COMMIT");
    return { deletedGroups: deleted, checkedGroups: due.rows.length, batchSize };
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch {}
    throw error;
  } finally {
    client.release();
  }
}

export async function processGroupExpiryBatch(pool, options = {}) {
  validatePool(pool);
  const remindersCreated = await createDueGroupExpiryReminders(pool);
  const deletion = await deleteExpiredGroups(pool, options);
  return { remindersCreated, ...deletion };
}
