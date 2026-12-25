import test from "node:test";
import http from "node:http";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { createDatabasePool } from "./database.js";
import { runMigrations } from "./migrations-runner.js";
import { createEitaaCookieLogin } from "./eitaa-cookie-login.js";
import { hashSessionToken } from "./sessions-repository.js";

const enabled = Boolean(process.env.DATABASE_URL);
const APP_TOKEN = "test-only-eitaa-cookie-login-token";
const ORIGIN = "https://mms8665-cloud.github.io";
const CSRF_SECRET = "eitaa-cookie-login-test-secret-at-least-32-bytes";

function createUserId() {
  return String(crypto.randomBytes(6).readUIntBE(0, 6) + 1);
}

function signedInitData(user, startParam = null, tamper = false) {
  const fields = new URLSearchParams({
    auth_date: String(Math.floor(Date.now() / 1000)),
    user: JSON.stringify(user),
    query_id: "cookie-login-test"
  });
  if (startParam !== null) fields.set("start_param", startParam);
  const checkString = [...fields.entries()]
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, value]) => `${key}=${value}`)
    .join("\n");
  const secretKey = crypto.createHmac("sha256", "WebAppData").update(APP_TOKEN).digest();
  const hash = crypto.createHmac("sha256", secretKey).update(checkString).digest("hex");
  fields.set("hash", tamper ? "0".repeat(64) : hash);
  return fields.toString();
}

function request(origin = ORIGIN) {
  return {
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    rawHeaders: ["Origin", origin, "Content-Type", "application/json"]
  };
}

test("PostgreSQL Eitaa cookie bootstrap validates initData before session creation and never returns raw token", {
  skip: !enabled
}, async () => {
  const pool = await createDatabasePool({
    databaseUrl: process.env.DATABASE_URL,
    sslMode: "disable"
  });
  const userId = createUserId();
  const user = { id: userId, first_name: "Cookie Bootstrap", username: "cookie_bootstrap_test" };
  let httpServer;

  try {
    await runMigrations(pool);
    const countSessions = async () => {
      const result = await pool.query(
        "SELECT COUNT(*)::int AS count FROM user_sessions WHERE eitaa_user_id = $1",
        [userId]
      );
      return result.rows[0].count;
    };

    const untrusted = await createEitaaCookieLogin({
      request: request("https://evil.example"),
      initData: signedInitData(user),
      pool,
      appToken: APP_TOKEN,
      allowedOrigins: new Set([ORIGIN]),
      csrfSecret: CSRF_SECRET
    });
    assert.equal(untrusted.status, 403);
    assert.equal(untrusted.body.error, "origin_not_allowed");
    assert.equal(await countSessions(), 0);

    const invalidSignature = await createEitaaCookieLogin({
      request: request(),
      initData: signedInitData(user, null, true),
      pool,
      appToken: APP_TOKEN,
      allowedOrigins: new Set([ORIGIN]),
      csrfSecret: CSRF_SECRET
    });
    assert.equal(invalidSignature.status, 401);
    assert.equal(invalidSignature.body.error, "invalid_signature");
    assert.equal(await countSessions(), 0);

    const invalidCsrfConfig = await createEitaaCookieLogin({
      request: request(),
      initData: signedInitData(user),
      pool,
      appToken: APP_TOKEN,
      allowedOrigins: new Set([ORIGIN]),
      csrfSecret: "too-short"
    });
    assert.equal(invalidCsrfConfig.status, 503);
    assert.equal(invalidCsrfConfig.body.error, "cookie_auth_not_configured");
    assert.equal(await countSessions(), 0);

    const startParam = "A".repeat(43);
    const login = await createEitaaCookieLogin({
      request: request(),
      initData: signedInitData(user, startParam),
      pool,
      appToken: APP_TOKEN,
      allowedOrigins: new Set([ORIGIN]),
      csrfSecret: CSRF_SECRET
    });
    assert.equal(login.status, 200);
    assert.equal(login.body.ok, true);
    assert.equal(login.body.user.id, userId);
    assert.equal(login.body.startParam, startParam);
    assert.equal(typeof login.body.csrfToken, "string");
    assert.equal(Object.hasOwn(login.body, "token"), false);
    assert.equal(Object.hasOwn(login.body, "session"), false);
    assert.match(login.setCookie,
      /^__Host-bisim_session=[A-Za-z0-9_-]{43}; Path=\/; Max-Age=\d+; HttpOnly; Secure; SameSite=None$/);

    const cookieToken = login.setCookie.split(";")[0].split("=")[1];
    const stored = await pool.query(
      "SELECT token_hash FROM user_sessions WHERE eitaa_user_id = $1",
      [userId]
    );
    assert.equal(stored.rowCount, 1);
    assert.equal(stored.rows[0].token_hash, hashSessionToken(cookieToken));
    assert.notEqual(stored.rows[0].token_hash, cookieToken);

    const repeatLogin = await createEitaaCookieLogin({
      request: request(),
      initData: signedInitData(user),
      pool,
      appToken: APP_TOKEN,
      allowedOrigins: new Set([ORIGIN]),
      csrfSecret: CSRF_SECRET
    });
    assert.equal(repeatLogin.status, 200);
    assert.equal(repeatLogin.body.isNewUser, false);
    assert.equal(await countSessions(), 2);

    const cookieBuildFailure = await createEitaaCookieLogin({
      request: request(),
      initData: signedInitData(user),
      pool,
      appToken: APP_TOKEN,
      allowedOrigins: new Set([ORIGIN]),
      csrfSecret: CSRF_SECRET,
      buildCookieResult() {
        throw new Error("simulated_cookie_serialization_failure");
      }
    });
    assert.equal(cookieBuildFailure.status, 503);
    assert.equal(cookieBuildFailure.body.error, "cookie_session_creation_failed");
    const revokedAfterBuildFailure = await pool.query(
      `SELECT revoked_at FROM user_sessions
       WHERE eitaa_user_id = $1
       ORDER BY created_at DESC
       LIMIT 1`,
      [userId]
    );
    assert.equal(revokedAfterBuildFailure.rowCount, 1);
    assert.notEqual(revokedAfterBuildFailure.rows[0].revoked_at, null);
    assert.equal(await countSessions(), 3);

    httpServer = http.createServer(async (incoming, response) => {
      try {
        if (incoming.method !== "POST" || incoming.url !== "/test-cookie-login") {
          response.writeHead(404, { "Content-Type": "application/json" });
          response.end(JSON.stringify({ ok: false, error: "not_found" }));
          return;
        }
        let rawBody = "";
        for await (const chunk of incoming) rawBody += chunk;
        const body = JSON.parse(rawBody);
        const result = await createEitaaCookieLogin({
          request: incoming,
          initData: body.initData,
          pool,
          appToken: APP_TOKEN,
          allowedOrigins: new Set([ORIGIN]),
          csrfSecret: CSRF_SECRET
        });
        if (result.setCookie) response.setHeader("Set-Cookie", result.setCookie);
        response.writeHead(result.status, {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store"
        });
        response.end(JSON.stringify(result.body));
      } catch {
        response.writeHead(500, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ ok: false, error: "test_http_error" }));
      }
    });
    await new Promise((resolve, reject) => {
      httpServer.once("error", reject);
      httpServer.listen(0, "127.0.0.1", resolve);
    });
    const httpBase = `http://127.0.0.1:${httpServer.address().port}`;

    const httpMissingOrigin = await fetch(httpBase + "/test-cookie-login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ initData: signedInitData(user) })
    });
    assert.equal(httpMissingOrigin.status, 400);
    assert.equal((await httpMissingOrigin.json()).error, "origin_header_invalid");
    assert.equal(httpMissingOrigin.headers.get("set-cookie"), null);

    const httpUntrustedOrigin = await fetch(httpBase + "/test-cookie-login", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://evil.example"
      },
      body: JSON.stringify({ initData: signedInitData(user) })
    });
    assert.equal(httpUntrustedOrigin.status, 403);
    assert.equal((await httpUntrustedOrigin.json()).error, "origin_not_allowed");
    assert.equal(httpUntrustedOrigin.headers.get("set-cookie"), null);

    const httpInvalidSignature = await fetch(httpBase + "/test-cookie-login", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: ORIGIN
      },
      body: JSON.stringify({ initData: signedInitData(user, null, true) })
    });
    assert.equal(httpInvalidSignature.status, 401);
    assert.equal((await httpInvalidSignature.json()).error, "invalid_signature");
    assert.equal(httpInvalidSignature.headers.get("set-cookie"), null);
    assert.equal(await countSessions(), 3);

    const httpLogin = await fetch(httpBase + "/test-cookie-login", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: ORIGIN
      },
      body: JSON.stringify({ initData: signedInitData(user, "B".repeat(43)) })
    });
    assert.equal(httpLogin.status, 200);
    const httpLoginBody = await httpLogin.json();
    assert.equal(httpLoginBody.ok, true);
    assert.equal(httpLoginBody.user.id, userId);
    assert.equal(httpLoginBody.startParam, "B".repeat(43));
    assert.equal(typeof httpLoginBody.csrfToken, "string");
    assert.equal(Object.hasOwn(httpLoginBody, "token"), false);
    assert.equal(Object.hasOwn(httpLoginBody, "session"), false);
    const httpSetCookie = httpLogin.headers.get("set-cookie");
    assert.match(httpSetCookie, /^__Host-bisim_session=/);
    assert.match(httpSetCookie, /HttpOnly/);
    assert.match(httpSetCookie, /Secure/);
    assert.match(httpSetCookie, /SameSite=None/);
    const httpCookieToken = httpSetCookie.split(";")[0].split("=")[1];
    const httpStoredHash = await pool.query(
      "SELECT token_hash FROM user_sessions WHERE eitaa_user_id = $1 AND token_hash = $2",
      [userId, hashSessionToken(httpCookieToken)]
    );
    assert.equal(httpStoredHash.rowCount, 1);
    assert.equal(await countSessions(), 4);
  } finally {
    if (httpServer?.listening) {
      await new Promise((resolve) => httpServer.close(() => resolve()));
    }
    await pool.query("DELETE FROM user_sessions WHERE eitaa_user_id = $1", [userId]).catch(() => {});
    await pool.query("DELETE FROM users WHERE eitaa_user_id = $1", [userId]).catch(() => {});
    await pool.end();
  }
});
