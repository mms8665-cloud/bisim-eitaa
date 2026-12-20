import { createDatabasePool } from "./database.js";
import { cleanupExpiredData } from "./maintenance.js";

async function main() {
  let pool;
  let exitCode = 0;

  try {
    const rawRetentionDays = process.env.RETENTION_DAYS ?? "30";
    if (!/^[1-9][0-9]{0,3}$/.test(rawRetentionDays)) {
      throw new Error("invalid_retention_days");
    }

    const retentionDays = Number(rawRetentionDays);
    if (!Number.isSafeInteger(retentionDays) || retentionDays > 3650) {
      throw new Error("invalid_retention_days");
    }

    pool = await createDatabasePool();
    if (!pool) {
      throw new Error("database_not_configured");
    }

    const result = await cleanupExpiredData(pool, { retentionDays });
    process.stdout.write(JSON.stringify({
      ok: true,
      ...result
    }) + "\n");
  } catch (error) {
    const code = error?.message === "database_not_configured"
      ? "database_not_configured"
      : error?.message === "invalid_retention_days"
        ? "invalid_retention_days"
        : "maintenance_cleanup_failed";
    process.stderr.write(JSON.stringify({ ok: false, error: code }) + "\n");
    exitCode = 1;
  } finally {
    if (pool) {
      try {
        await pool.end();
      } catch {
        process.stderr.write(JSON.stringify({
          ok: false,
          error: "database_pool_close_failed"
        }) + "\n");
        exitCode = 1;
      }
    }
  }

  process.exitCode = exitCode;
}

await main();
