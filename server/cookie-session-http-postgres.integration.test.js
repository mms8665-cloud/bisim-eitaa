import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import { createDatabasePool } from "./database.js";
import { runMigrations } from "./migrations-runner.js";
import {
  createSessionInDatabase,
  revokeSession
} from "./sessions-repository.js";
import {
  authorizeCookieHttpRequest
} from "./request-security-policy.js";
import {
  buildSessionCookieLoginResult,
  buildSessionCookieLogoutHeader
} from "./cookie-session-lifecycle.js";
import {
  createCookieSessionAuthenticator
} from "./cookie-session-auth.js";
import {
  handleCredentialedCorsRequest
} from "./credentialed-cors-http-adapter.js";

const enabled = Boolean(process.env.DATABASE_URL);
const ORIGIN = "https://mms8665-cloud.github.io";
const CSRF_SECRET = "postgres-http-cookie-session-test-secret-at-least-32-bytes";

function createTestUserId() {
  return String(crypto.randomBytes(6).readUIntBE(0, 6) + 1);
}

function sendJson(response, status, payload) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  });
  response.end(JSON.stringify(payload));
}

function authFailureStatus(reason) {
  if (reason === "origin_not_allowed" || reason === "csrf_token_required" ||
      reason === "csrf_token_invalid") return 403;
  if (reason === "method_not_allowed") return 405;
  if (reason === "csrf_not_configured") return 503;
  if (reason === "invalid_request" || reason === "request_headers_invalid" ||
      reason === "origin_header_invalid" || reason === "csrf_header_invalid" ||
      reason === "method_override_not_allowed") return 400;
  return 401;
}

test("PostgreSQL + real HTTP: credentialed CORS, cookie session, CSRF and logout compose end-to-end", {
  skip: !enabled
}, async (t) => {
  const pool = await createDatabasePool({
    databaseUrl: process.env.DATABASE_URL,
    sslMode: "disable"
  });
  const userId = createTestUserId();
  const user = {
    id: userId,
    firstName: "HTTP Cookie Session Integration",
    username: "http_cookie_session_test"
  };
  const allowedOrigins = new Set([ORIGIN]);
  const authOptions = { allowedOrigins, csrfSecret: CSRF_SECRET };
  const authenticate = createCookieSessionAuthenticator(pool, authOptions);
  let server;
  let baseUrl;

  try {
    await runMigrations(pool);
    server = http.createServer(async (request, response) => {
      try {
        const cors = handleCredentialedCorsRequest(request, response, {
          allowedOrigins
        });
        if (cors.handled) return;

        if (request.url === "/test-login" && request.method === "POST") {
          const session = await createSessionInDatabase(pool, user);
          const login = buildSessionCookieLoginResult(session, {
            csrfSecret: CSRF_SECRET
          });
          response.setHeader("Set-Cookie", login.setCookie);
          return sendJson(response, 200, {
            ok: true,
            csrfToken: login.csrfToken,
            expiresAt: login.expiresAt,
            expiresIn: login.expiresIn
          });
        }

        if (request.url === "/protected" &&
            (request.method === "GET" || request.method === "POST")) {
          const auth = await authenticate(request);
          if (!auth.ok) {
            return sendJson(response, auth.status, {
              ok: false,
              error: auth.error
            });
          }
          return sendJson(response, 200, {
            ok: true,
            user: auth.user,
            requiresCsrf: auth.requiresCsrf
          });
        }

        if (request.url === "/logout" && request.method === "POST") {
          const decision = authorizeCookieHttpRequest(request, authOptions);
          if (!decision.allowed) {
            return sendJson(response, authFailureStatus(decision.reason), {
              ok: false,
              error: decision.reason
            });
          }
          await revokeSession(pool, decision.sessionToken);
          response.setHeader("Set-Cookie", buildSessionCookieLogoutHeader());
          return sendJson(response, 200, { ok: true, loggedOut: true });
        }

        return sendJson(response, 404, { ok: false, error: "not_found" });
      } catch {
        return sendJson(response, 500, { ok: false, error: "test_server_error" });
      }
    });

    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
    t.after(async () => {
      await new Promise((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
    });

    const loginResponse = await fetch(baseUrl + "/test-login", {
      method: "POST",
      headers: { Origin: ORIGIN }
    });
    assert.equal(loginResponse.status, 200);
    assert.equal(loginResponse.headers.get("access-control-allow-origin"), ORIGIN);
    assert.equal(loginResponse.headers.get("access-control-allow-credentials"), "true");
    const loginBody = await loginResponse.json();
    assert.equal(loginBody.ok, true);
    assert.equal(typeof loginBody.csrfToken, "string");
    assert.equal(Object.hasOwn(loginBody, "token"), false);
    const setCookie = loginResponse.headers.get("set-cookie");
    assert.match(setCookie, /^__Host-bisim_session=/);
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /Secure/);
    assert.match(setCookie, /SameSite=None/);
    const cookiePair = setCookie.split(";")[0];

    const preflight = await fetch(baseUrl + "/protected", {
      method: "OPTIONS",
      headers: {
        Origin: ORIGIN,
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "content-type, x-csrf-token"
      }
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get("access-control-allow-credentials"), "true");
    assert.equal(preflight.headers.get("access-control-allow-methods"), "GET, POST, OPTIONS");
    assert.equal(preflight.headers.get("access-control-allow-headers"),
      "Content-Type, Authorization, X-CSRF-Token");

    const getResponse = await fetch(baseUrl + "/protected", {
      headers: { Origin: ORIGIN, Cookie: cookiePair }
    });
    assert.equal(getResponse.status, 200);
    assert.deepEqual((await getResponse.json()).user, {
      id: userId,
      firstName: user.firstName,
      username: user.username
    });

    const missingCsrf = await fetch(baseUrl + "/protected", {
      method: "POST",
      headers: { Origin: ORIGIN, Cookie: cookiePair }
    });
    assert.equal(missingCsrf.status, 403);
    assert.equal((await missingCsrf.json()).error, "csrf_token_required");

    const mutation = await fetch(baseUrl + "/protected", {
      method: "POST",
      headers: {
        Origin: ORIGIN,
        Cookie: cookiePair,
        "X-CSRF-Token": loginBody.csrfToken
      }
    });
    assert.equal(mutation.status, 200);
    assert.equal((await mutation.json()).requiresCsrf, true);

    const logout = await fetch(baseUrl + "/logout", {
      method: "POST",
      headers: {
        Origin: ORIGIN,
        Cookie: cookiePair,
        "X-CSRF-Token": loginBody.csrfToken
      }
    });
    assert.equal(logout.status, 200);
    assert.match(logout.headers.get("set-cookie"), /Max-Age=0/);
    assert.deepEqual(await logout.json(), { ok: true, loggedOut: true });

    const afterLogout = await fetch(baseUrl + "/protected", {
      headers: { Origin: ORIGIN, Cookie: cookiePair }
    });
    assert.equal(afterLogout.status, 401);
    assert.equal((await afterLogout.json()).error, "session_invalid_or_expired");

    const untrusted = await fetch(baseUrl + "/protected", {
      headers: { Origin: "https://evil.example", Cookie: cookiePair }
    });
    assert.equal(untrusted.status, 403);
    assert.equal(untrusted.headers.get("access-control-allow-origin"), null);
  } finally {
    if (server?.listening) {
      await new Promise((resolve) => server.close(() => resolve()));
    }
    await pool.query("DELETE FROM user_sessions WHERE eitaa_user_id = $1", [userId]).catch(() => {});
    await pool.query("DELETE FROM users WHERE eitaa_user_id = $1", [userId]).catch(() => {});
    await pool.end();
  }
});
