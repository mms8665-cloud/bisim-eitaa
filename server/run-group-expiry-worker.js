import { createDatabasePool } from "./database.js";
import { processGroupExpiryBatch } from "./group-expiry.js";

const POLL_INTERVAL_MS = 60_000;
const controller = new AbortController();
let pool;
let shuttingDown = false;

function wait(milliseconds, signal) {
  return new Promise(resolve => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, milliseconds);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  // Let the current transaction finish or roll back before closing the pool.
  controller.abort();
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

try {
  pool = await createDatabasePool();
  if (!pool) throw new Error("database_not_configured");
  process.stdout.write("Group expiry worker started.\n");
  while (!controller.signal.aborted) {
    try {
      const result = await processGroupExpiryBatch(pool);
      if (result.remindersCreated || result.deletedGroups) {
        process.stdout.write(JSON.stringify(result) + "\n");
      }
    } catch {
      process.stderr.write("Group expiry batch failed; it will be retried.\n");
    }
    if (!controller.signal.aborted) await wait(POLL_INTERVAL_MS, controller.signal);
  }
} catch {
  process.stderr.write("Group expiry worker could not start.\n");
  process.exitCode = 1;
  await shutdown();
} finally {
  // Always release the PostgreSQL pool, including startup failures and signals.
  if (pool && typeof pool.end === "function") {
    try {
      await pool.end();
    } catch {
      process.stderr.write("Group expiry worker database pool could not close cleanly.\n");
      process.exitCode = 1;
    }
  }
}
