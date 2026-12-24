import { createDatabasePool } from "./database.js";
import { createLiveKitRevocationAdapter } from "./livekit-revocation-adapter.js";
import { runAudioRevocationWorker } from "./group-audio-revocation-runner.js";

function requiredEnvironment(name) {
  const value = process.env[name];
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${name.toLowerCase()}_required`);
  }
  return value.trim();
}

function positiveIntegerEnvironment(name, fallback, minimum, maximum) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  if (!/^(0|[1-9][0-9]*)$/.test(raw)) throw new Error(`${name.toLowerCase()}_invalid`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${name.toLowerCase()}_invalid`);
  }
  return value;
}

let pool;
let shuttingDown = false;
const controller = new AbortController();

function requestShutdown(signalName) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.info(`audio_revocation_worker_shutdown_requested signal=${signalName}`);
  controller.abort();
}

process.on("SIGTERM", () => requestShutdown("SIGTERM"));
process.on("SIGINT", () => requestShutdown("SIGINT"));

try {
  requiredEnvironment("DATABASE_URL");
  requiredEnvironment("LIVEKIT_URL");
  requiredEnvironment("LIVEKIT_API_KEY");
  requiredEnvironment("LIVEKIT_API_SECRET");

  const pollIntervalMs = positiveIntegerEnvironment("AUDIO_REVOCATION_POLL_MS", 2000, 250, 60_000);
  const batchSize = positiveIntegerEnvironment("AUDIO_REVOCATION_BATCH_SIZE", 1, 1, 2);
  const visibilityTimeoutSeconds = positiveIntegerEnvironment(
    "AUDIO_REVOCATION_VISIBILITY_SECONDS", 90, 60, 3600
  );

  pool = await createDatabasePool();
  if (!pool) throw new Error("database_not_configured");
  try {
    await pool.query("SELECT 1");
  } catch {
    throw new Error("database_unavailable");
  }
  try {
    await pool.query(
      "SELECT revocation_id, livekit_room_name, participant_identity FROM group_audio_revocation_outbox LIMIT 0"
    );
  } catch {
    throw new Error("audio_revocation_schema_unavailable");
  }

  const revokeParticipant = createLiveKitRevocationAdapter();
  console.info("audio_revocation_worker_started");

  const result = await runAudioRevocationWorker({
    pool,
    revokeParticipant,
    signal: controller.signal,
    pollIntervalMs,
    batchSize,
    visibilityTimeoutSeconds,
    onError(error) {
      const code = typeof error?.code === "string" && /^[a-zA-Z0-9_.:-]{1,120}$/.test(error.code)
        ? error.code : "worker_iteration_failed";
      console.error(`audio_revocation_worker_iteration_error code=${code}`);
    },
    onProgress(progress) {
      console.info(
        `audio_revocation_worker_heartbeat batches=${progress.batches} claimed=${progress.claimed} ` +
        `completed=${progress.completed} retried=${progress.retried} errors=${progress.errors}`
      );
    }
  });

  console.info(
    `audio_revocation_worker_stopped batches=${result.batches} claimed=${result.claimed} ` +
    `completed=${result.completed} retried=${result.retried} errors=${result.errors}`
  );
} catch (error) {
  const code = typeof error?.message === "string" && /^[a-zA-Z0-9_.:-]{1,120}$/.test(error.message)
    ? error.message : "worker_startup_failed";
  console.error(`audio_revocation_worker_failed code=${code}`);
  process.exitCode = 1;
} finally {
  if (pool) {
    try {
      await pool.end();
    } catch {
      console.error("audio_revocation_worker_database_shutdown_failed");
      process.exitCode = 1;
    }
  }
}
