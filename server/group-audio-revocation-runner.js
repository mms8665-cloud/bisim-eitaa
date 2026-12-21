import { processAudioRevocationBatch } from "./group-audio-revocation-worker.js";

const DEFAULT_POLL_INTERVAL_MS = 2_000;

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
 * The adapter must enforce its own finite network timeout. Shutdown waits for
 * the current batch to settle so claimed jobs are not abandoned mid-request.
 */
export async function runAudioRevocationWorker({
  pool,
  revokeParticipant,
  signal,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  batchSize,
  visibilityTimeoutSeconds,
  onError = () => {},
  wait = waitForNextPoll
}) {
  if (!pool || typeof pool.connect !== "function") throw new Error("database_not_configured");
  if (typeof revokeParticipant !== "function") throw new Error("revocation_adapter_required");
  if (!signal || typeof signal.addEventListener !== "function" || typeof signal.aborted !== "boolean")
    throw new Error("abort_signal_required");
  if (!Number.isInteger(pollIntervalMs) || pollIntervalMs < 250 || pollIntervalMs > 60_000)
    throw new Error("invalid_poll_interval");
  if (typeof onError !== "function" || typeof wait !== "function")
    throw new Error("invalid_worker_callback");

  const options = { batchSize, visibilityTimeoutSeconds };
  let batches = 0;
  let claimed = 0;
  let completed = 0;
  let retried = 0;
  let errors = 0;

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

    if (signal.aborted) break;
    if (!summary || summary.claimed === 0) {
      await wait(pollIntervalMs, signal);
    }
  }

  return { stopped: true, batches, claimed, completed, retried, errors };
}
