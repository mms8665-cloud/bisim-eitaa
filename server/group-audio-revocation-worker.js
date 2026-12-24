const DEFAULT_VISIBILITY_TIMEOUT_SECONDS = 60;
const DEFAULT_BATCH_SIZE = 10;
const BASE_RETRY_SECONDS = 5;
const MAX_RETRY_SECONDS = 15 * 60;
const ERROR_CODE_PATTERN = /^[a-zA-Z0-9_.:-]{1,120}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function safeErrorCode(error) {
  const candidate = typeof error?.code === "string" ? error.code : "revocation_failed";
  return ERROR_CODE_PATTERN.test(candidate) ? candidate : "revocation_failed";
}

function validatePool(pool) {
  if (!pool || typeof pool.connect !== "function") throw new Error("database_not_configured");
}

export async function claimAudioRevocationJobs(pool, {
  batchSize = DEFAULT_BATCH_SIZE,
  visibilityTimeoutSeconds = DEFAULT_VISIBILITY_TIMEOUT_SECONDS,
  groupId = null
} = {}) {
  validatePool(pool);
  if (groupId !== null && (typeof groupId !== "string" || !UUID_PATTERN.test(groupId))) {
    throw new Error("invalid_group_id");
  }
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 100) throw new Error("invalid_batch_size");
  if (!Number.isInteger(visibilityTimeoutSeconds) || visibilityTimeoutSeconds < 10 || visibilityTimeoutSeconds > 3600)
    throw new Error("invalid_visibility_timeout");
  const client = await pool.connect();
  try {
    const result = await client.query(
      `WITH due_jobs AS (
         SELECT revocation_id
         FROM group_audio_revocation_outbox
         WHERE
           (
             (state IN ('pending', 'retry') AND next_attempt_at <= NOW())
             OR
             (state = 'processing' AND claimed_at <= NOW() - make_interval(secs => $2))
           )
           AND ($3::uuid IS NULL OR group_id = $3::uuid)
         ORDER BY next_attempt_at, created_at
         LIMIT $1
         FOR UPDATE SKIP LOCKED
       )
       UPDATE group_audio_revocation_outbox AS job
       SET state = 'processing',
           attempts = job.attempts + 1,
           claimed_at = NOW(),
           claim_token = gen_random_uuid(),
           updated_at = NOW()
       FROM due_jobs
       WHERE job.revocation_id = due_jobs.revocation_id
       RETURNING job.revocation_id, job.lease_id, job.group_id, job.participant_identity,
                 job.livekit_room_name, job.turn_id, job.claim_token, job.attempts`,
      [batchSize, visibilityTimeoutSeconds, groupId]
    );
    return result.rows;
  } finally {
    client.release();
  }
}

export async function completeAudioRevocationJob(pool, { revocationId, claimToken }) {
  validatePool(pool);
  const result = await pool.query(
    `WITH completed AS (
       UPDATE group_audio_revocation_outbox
       SET state = 'completed', completed_at = NOW(), claimed_at = NULL,
           claim_token = NULL, last_error_code = NULL, updated_at = NOW()
       WHERE revocation_id = $1 AND state = 'processing' AND claim_token = $2
       RETURNING revocation_id, participant_id
     ),
     participant_update AS (
       UPDATE group_audio_turn_participants AS participant
       SET state = 'revoked', revoked_at = NOW(), updated_at = NOW()
       FROM completed
       WHERE participant.participant_id = completed.participant_id
         AND participant.state = 'revoking'
       RETURNING participant.participant_id
     )
     SELECT revocation_id FROM completed`,
    [revocationId, claimToken]
  );
  return result.rowCount === 1;
}

export async function retryAudioRevocationJob(pool, { revocationId, claimToken, errorCode }) {
  validatePool(pool);
  const normalizedCode = typeof errorCode === "string" && ERROR_CODE_PATTERN.test(errorCode)
    ? errorCode : "revocation_failed";
  const result = await pool.query(
    `UPDATE group_audio_revocation_outbox
     SET state = 'retry',
         next_attempt_at = NOW() + make_interval(secs => LEAST($3, $4 * POWER(2, LEAST(attempts - 1, 10)))),
         claimed_at = NULL, claim_token = NULL,
         last_error_code = $5, updated_at = NOW()
     WHERE revocation_id = $1 AND state = 'processing' AND claim_token = $2
     RETURNING revocation_id`,
    [revocationId, claimToken, MAX_RETRY_SECONDS, BASE_RETRY_SECONDS, normalizedCode]
  );
  return result.rowCount === 1;
}

/**
 * Processes one bounded batch. The injected adapter must resolve only after
 * the remote service confirms that this participant can no longer publish.
 * Ambiguous responses must reject and remain retryable.
 */
export async function processAudioRevocationBatch(pool, revokeParticipant, options = {}) {
  validatePool(pool);
  if (typeof revokeParticipant !== "function") throw new Error("revocation_adapter_required");
  const jobs = await claimAudioRevocationJobs(pool, options);
  const summary = { claimed: jobs.length, completed: 0, retried: 0, staleClaims: 0 };

  for (const job of jobs) {
    try {
      const result = await revokeParticipant({
        roomName: job.livekit_room_name,
        participantIdentity: job.participant_identity,
        idempotencyKey: job.revocation_id
      });
      if (result?.confirmed !== true) throw Object.assign(new Error("revocation_not_confirmed"), { code: "revocation_not_confirmed" });
      const completed = await completeAudioRevocationJob(pool, {
        revocationId: job.revocation_id, claimToken: job.claim_token
      });
      if (completed) summary.completed += 1;
      else summary.staleClaims += 1;
    } catch (error) {
      const retried = await retryAudioRevocationJob(pool, {
        revocationId: job.revocation_id,
        claimToken: job.claim_token,
        errorCode: safeErrorCode(error)
      });
      if (retried) summary.retried += 1;
      else summary.staleClaims += 1;
    }
  }
  return summary;
}
