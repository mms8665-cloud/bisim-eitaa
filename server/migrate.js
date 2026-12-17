import { createDatabasePool } from "./database.js";
import { runMigrations } from "./migrations-runner.js";

const pool = await createDatabasePool();
if (!pool) {
  console.error("DATABASE_URL is required to run migrations.");
  process.exitCode = 1;
} else {
  try {
    const applied = await runMigrations(pool);
    console.log(applied.length ? `Applied migrations: ${applied.join(", ")}` : "Database schema is already up to date.");
  } catch {
    console.error("Database migration failed. Review the database host logs securely.");
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}
