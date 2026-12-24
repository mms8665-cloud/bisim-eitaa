import { processAudioRevocationBatch } from "./group-audio-revocation-worker.js";

const DEFAULT_POLL_INTERVAL_MS = 2_000;
const DEFAULT_PROGRESS_INTERVAL_MS = 30_000;

function waitForNextPoll(milliseconds, signal) {
  return new Promise(resolve => {
    if (signal?.aborted) return resolve();
    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, milliseconds);
    signal?.addEventListener("abort", finish, { once: true });
  });
}

/**
 * Runs bounded revocation batches until the supplied AbortSignal is aborted.
 * Progress callbacks contain aggregate counters only; no room or participant
 * identifiers are exposed. The adapter must enforce its own finite timeout.
 */
export async function runAudioRevocationWorker({
  pool,
  revokeParticipant,
  signal,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  progressIntervalMs = DEFAULT_PROGRESS_INTERVAL_MS,
  batchSize,
  visibilityTimeoutSeconds,
  onError = () => {},
  onProgress = () => {},
  wait = waitForNextPoll,
  now = Date.now
}) {
  if (!pool || typeof pool.connect !== "function") throw new Error("database_not_configured");
  if (typeof revokeParticipant !== "function") throw new Error("revocation_adapter_required");
  if (!signal || typeof signal.addEventListener !== "function" || typeof signal.aborted !== "boolean")
    throw new Error("abort_signal_required");
  if (!Number.isInteger(pollIntervalMs) || pollIntervalMs < 250 || pollIntervalMs > 60_000)
    throw new Error("invalid_poll_interval");
  if (!Number.isInteger(progressIntervalMs) || progressIntervalMs < 1_000 || progressIntervalMs > 300_000)
    throw new Error("invalid_progress_interval");
  if (typeof onError !== "function" || typeof onProgress !== "function" ||
      typeof wait !== "function" || typeof now !== "function")
    throw new Error("invalid_worker_callback");

  const options = { batchSize, visibilityTimeoutSeconds };
  let batches = 0;
  let claimed = 0;
  let completed = 0;
  let retried = 0;
  let errors = 0;
  let lastProgressAt = now();

  while (!signal.aborted) {
    let summary;
    try {
      summary = await processAudioRevocationBatch(pool, revokeParticipant, options);
      batches += 1;
      claimed += summary.claimed;
      completed += summary.completed;
      retried += summary.retried;
    } catch (error) {
      errors += 1;
      try { onError(error); } catch { /* An observer must not terminate the worker. */ }
    }

    const currentTime = now();
    if (currentTime - lastProgressAt >= progressIntervalMs) {
      lastProgressAt = currentTime;
      try {
        onProgress({
          batches, claimed, completed, retried, errors,
          lastBatch: summary ? {
            claimed: summary.claimed,
            completed: summary.completed,
            retried: summary.retried,
            staleClaims: summary.staleClaims
          } : null
        });
      } catch { /* A monitoring callback must not terminate the worker. */ }
    }

    if (signal.aborted) break;
    if (!summary || summary.claimed === 0) {
      await wait(pollIntervalMs, signal);
    }
  }

  return { stopped: true, batches, claimed, completed, retried, errors };
}
