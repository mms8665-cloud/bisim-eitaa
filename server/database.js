const DEFAULT_POOL_OPTIONS = Object.freeze({
  max: 10,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000,
  application_name: "bisim-eitaa-api"
});

export async function createDatabasePool({
  databaseUrl = process.env.DATABASE_URL || "",
  sslMode = process.env.DATABASE_SSL || "require",
  loadPg = () => import("pg")
} = {}) {
  if (typeof databaseUrl !== "string" || !databaseUrl.trim()) return null;
  if (sslMode !== "require" && sslMode !== "disable") {
    throw new Error("DATABASE_SSL must be either 'require' or 'disable'");
  }

  let pg;
  try {
    pg = await loadPg();
  } catch {
    throw new Error("PostgreSQL driver is unavailable; install server dependencies");
  }

  const Pool = pg.Pool ?? pg.default?.Pool;
  if (typeof Pool !== "function") {
    throw new Error("PostgreSQL driver does not expose Pool");
  }

  return new Pool({
    ...DEFAULT_POOL_OPTIONS,
    connectionString: databaseUrl,
    ssl: sslMode === "disable" ? false : { rejectUnauthorized: true }
  });
}

export async function checkDatabase(pool) {
  if (!pool || typeof pool.query !== "function") return false;
  await pool.query("SELECT 1");
  return true;
}
