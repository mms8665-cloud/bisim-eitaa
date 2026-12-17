import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const DEFAULT_MIGRATIONS_DIRECTORY = fileURLToPath(new URL("./migrations/", import.meta.url));
const MIGRATION_LOCK_KEY = "718402991";

export async function runMigrations(pool, {
  migrationsDirectory = DEFAULT_MIGRATIONS_DIRECTORY,
  readdirFn = readdir,
  readFileFn = readFile
} = {}) {
  if (!pool || typeof pool.connect !== "function") {
    throw new Error("database_not_configured");
  }

  const client = await pool.connect();
  const appliedNow = [];
  let lockAcquired = false;
  try {
    await client.query("SELECT pg_advisory_lock($1)", [MIGRATION_LOCK_KEY]);
    lockAcquired = true;
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);

    const files = (await readdirFn(migrationsDirectory))
      .filter((name) => /^\d{3}_[a-z0-9_]+\.sql$/.test(name))
      .sort();

    const existing = await client.query("SELECT version FROM schema_migrations");
    const applied = new Set(existing.rows.map((row) => row.version));

    for (const file of files) {
      if (applied.has(file)) continue;
      const sql = await readFileFn(new URL(`file://${migrationsDirectory.replace(/\\\\/g, "/")}/${file}`), "utf8");
      if (typeof sql !== "string" || !sql.trim()) {
        throw new Error(`Migration file is empty: ${file}`);
      }

      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query("INSERT INTO schema_migrations (version) VALUES ($1)", [file]);
        await client.query("COMMIT");
        appliedNow.push(file);
      } catch (error) {
        try { await client.query("ROLLBACK"); } catch {}
        throw error;
      }
    }
    return appliedNow;
  } finally {
    if (lockAcquired) {
      try { await client.query("SELECT pg_advisory_unlock($1)", [MIGRATION_LOCK_KEY]); } catch {}
    }
    client.release();
  }
}
