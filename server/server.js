import http from "node:http";
import { validateEitaaInitData } from "./auth.js";
import { checkDatabase, createDatabasePool } from "./database.js";
import { createSessionInDatabase, findSessionUser, getBearerToken, revokeSession } from "./sessions-repository.js";
import { createGroupInDatabase, findGroupCreatedByUser, GroupPersistenceError } from "./groups-repository.js";

const PORT = Number(process.env.PORT || 3000);
const EITAA_APP_TOKEN = process.env.EITAA_APP_TOKEN || "";
const ALLOWED_ORIGINS = new Set(
  (process.env.ALLOWED_ORIGINS || "https://mms8665-cloud.github.io")
    .split(",").map((value) => value.trim()).filter(Boolean)
);
const databasePool = await createDatabasePool();

function sendJson(response, status, payload) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer"
  });
  response.end(JSON.stringify(payload));
}

async function readJson(request, maxBytes = 16 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBytes) throw new Error("body_too_large");
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw new Error("invalid_json"); }
}

const server = http.createServer(async (request, response) => {
  const origin = request.headers.origin;
  if (origin && ALLOWED_ORIGINS.has(origin)) {
    response.setHeader("Access-Control-Allow-Origin", origin);
    response.setHeader("Vary", "Origin");
    response.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    response.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  }

  if (request.method === "OPTIONS") {
    if (origin && !ALLOWED_ORIGINS.has(origin)) {
      return sendJson(response, 403, { ok: false, error: "origin_not_allowed" });
    }
    response.writeHead(204);
    return response.end();
  }

  if (request.url === "/health" && request.method === "GET") {
    return sendJson(response, 200, {
      ok: true, service: "bisim-eitaa-server", status: "running"
    });
  }

  if (request.url === "/health/ready" && request.method === "GET") {
    if (!databasePool) {
      return sendJson(response, 503, {
        ok: false, status: "not_ready", database: "not_configured"
      });
    }
    try {
      await checkDatabase(databasePool);
      return sendJson(response, 200, { ok: true, status: "ready", database: "connected" });
    } catch {
      return sendJson(response, 503, {
        ok: false, status: "not_ready", database: "unavailable"
      });
    }
  }

  if (request.url === "/api/v1/status" && request.method === "GET") {
    return sendJson(response, 200, {
      ok: true,
      service: "bisim-eitaa",
      apiVersion: 1,
      stage: "authentication-foundation",
      authentication: EITAA_APP_TOKEN ? "configured" : "not_configured",
      database: databasePool ? "configured" : "not_configured",
      sessions: databasePool ? "available" : "waiting_for_database",
      realtimeAudio: "not_implemented"
    });
  }

  if (request.url === "/api/v1/auth/eitaa" && request.method === "POST") {
    if (!EITAA_APP_TOKEN) {
      return sendJson(response, 503, { ok: false, error: "auth_not_configured" });
    }
    let body;
    try { body = await readJson(request); }
    catch (error) {
      const tooLarge = error.message === "body_too_large";
      return sendJson(response, tooLarge ? 413 : 400, {
        ok: false, error: tooLarge ? "body_too_large" : "invalid_json"
      });
    }

    const result = validateEitaaInitData(body?.initData, EITAA_APP_TOKEN);
    if (!result.valid) {
      return sendJson(response, 401, { ok: false, error: result.error });
    }
    if (!databasePool) {
      return sendJson(response, 503, { ok: false, error: "database_not_configured" });
    }
    try {
      const session = await createSessionInDatabase(databasePool, result.user);
      return sendJson(response, 200, {
        ok: true,
        authenticated: true,
        user: result.user,
        session: { token: session.token, expiresAt: session.expiresAt, expiresIn: session.expiresIn }
      });
    } catch {
      return sendJson(response, 503, { ok: false, error: "session_creation_failed" });
    }
  }

  if (request.url === "/api/v1/groups/mine" && request.method === "GET") {
    const token = getBearerToken(request);
    if (!token) return sendJson(response, 401, { ok: false, error: "session_required" });
    if (!databasePool) {
      return sendJson(response, 503, { ok: false, error: "database_not_configured" });
    }

    let user;
    try {
      user = await findSessionUser(databasePool, token);
    } catch {
      return sendJson(response, 503, { ok: false, error: "session_lookup_failed" });
    }
    if (!user) {
      return sendJson(response, 401, { ok: false, error: "session_invalid_or_expired" });
    }

    try {
      const group = await findGroupCreatedByUser(databasePool, user);
      return sendJson(response, 200, { ok: true, group });
    } catch (error) {
      if (error instanceof GroupPersistenceError &&
          error.code === "database_not_configured") {
        return sendJson(response, 503, { ok: false, error: error.code });
      }
      return sendJson(response, 503, { ok: false, error: "group_lookup_failed" });
    }
  }

  if (request.url === "/api/v1/groups" && request.method === "POST") {
    const token = getBearerToken(request);
    if (!token) return sendJson(response, 401, { ok: false, error: "session_required" });
    if (!databasePool) {
      return sendJson(response, 503, { ok: false, error: "database_not_configured" });
    }

    let user;
    try {
      user = await findSessionUser(databasePool, token);
    } catch {
      return sendJson(response, 503, { ok: false, error: "session_lookup_failed" });
    }
    if (!user) {
      return sendJson(response, 401, { ok: false, error: "session_invalid_or_expired" });
    }

    let body;
    try { body = await readJson(request); }
    catch (error) {
      const tooLarge = error.message === "body_too_large";
      return sendJson(response, tooLarge ? 413 : 400, {
        ok: false, error: tooLarge ? "body_too_large" : "invalid_json"
      });
    }
    if (!body || typeof body !== "object" || Array.isArray(body) ||
        Object.keys(body).some((key) => !["name", "category", "visibility"].includes(key))) {
      return sendJson(response, 400, { ok: false, error: "invalid_group_data" });
    }

    try {
      const group = await createGroupInDatabase(databasePool, {
        authenticatedUser: user,
        name: body.name,
        category: body.category,
        visibility: body.visibility
      });
      return sendJson(response, 201, { ok: true, group });
    } catch (error) {
      if (error instanceof GroupPersistenceError) {
        if (error.code === "group_creation_limit_reached") {
          return sendJson(response, 409, { ok: false, error: error.code });
        }
        if (error.code === "invalid_group_data" ||
            error.code === "invalid_owner_id" ||
            error.code === "invalid_group_name" ||
            error.code === "invalid_group_category" ||
            error.code === "invalid_group_visibility") {
          return sendJson(response, 400, { ok: false, error: error.code });
        }
        if (error.code === "database_not_configured") {
          return sendJson(response, 503, { ok: false, error: error.code });
        }
      }
      return sendJson(response, 503, { ok: false, error: "group_creation_failed" });
    }
  }

  if (request.url === "/api/v1/me" && request.method === "GET") {
    if (!databasePool) {
      return sendJson(response, 503, { ok: false, error: "database_not_configured" });
    }
    const token = getBearerToken(request);
    if (!token) return sendJson(response, 401, { ok: false, error: "session_required" });
    try {
      const user = await findSessionUser(databasePool, token);
      if (!user) return sendJson(response, 401, { ok: false, error: "session_invalid_or_expired" });
      return sendJson(response, 200, { ok: true, user });
    } catch {
      return sendJson(response, 503, { ok: false, error: "session_lookup_failed" });
    }
  }

  if (request.url === "/api/v1/auth/logout" && request.method === "POST") {
    if (!databasePool) {
      return sendJson(response, 503, { ok: false, error: "database_not_configured" });
    }
    const token = getBearerToken(request);
    if (!token) return sendJson(response, 401, { ok: false, error: "session_required" });
    try {
      await revokeSession(databasePool, token);
      return sendJson(response, 200, { ok: true, loggedOut: true });
    } catch {
      return sendJson(response, 503, { ok: false, error: "session_logout_failed" });
    }
  }

  if (request.url === "/health" || request.url === "/health/ready" ||
      request.url === "/api/v1/status" || request.url === "/api/v1/auth/eitaa" ||
      request.url === "/api/v1/me" || request.url === "/api/v1/auth/logout" ||\n      request.url === "/api/v1/groups" || request.url === "/api/v1/groups/mine") {
    return sendJson(response, 405, { ok: false, error: "method_not_allowed" });
  }
  if (request.method !== "GET" && request.method !== "POST") {
    return sendJson(response, 405, { ok: false, error: "method_not_allowed" });
  }
  return sendJson(response, 404, { ok: false, error: "not_found" });
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Bisim Eitaa API listening on port ${PORT}`);
});

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  server.close(async () => {
    if (databasePool) {
      try { await databasePool.end(); }
      catch { process.exitCode = 1; }
    }
  });
  setTimeout(() => {
    server.closeAllConnections();
    process.exit(1);
  }, 10_000).unref();
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
