import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import { createDatabasePool } from "./database.js";
import { runMigrations } from "./migrations-runner.js";
import { createSessionInDatabase } from "./sessions-repository.js";
import { buildSessionCookieLoginResult } from "./cookie-session-lifecycle.js";
import {
  createCookieSessionAuthenticator
} from "./cookie-session-auth.js";
import { createCookieSessionLogout } from "./cookie-session-logout.js";
import { createCookieSessionRouteGuard } from "./cookie-session-route-guard.js";
import {
  handleCredentialedCorsRequest
} from "./credentialed-cors-http-adapter.js";

const enabled = Boolean(process.env.DATABASE_URL);
const ORIGIN = "https://mms8665-cloud.github.io";
const CSRF_SECRET = "postgres-http-cookie-session-test-secret-at-least-32-bytes";
const PRIVATE_ROUTE_MATRIX = [
  { method: "POST", path: "/api/v1/groups/test-group/invites" },
  { method: "POST", path: "/api/v1/invites/accept" },
  { method: "POST", path: "/api/v1/groups/test-group/requests/test-request/decision" },
  { method: "GET", path: "/api/v1/groups/test-group/requests" },
  { method: "POST", path: "/api/v1/groups/test-group/requests" },
  { method: "POST", path: "/api/v1/groups/test-group/leave" },
  { method: "GET", path: "/api/v1/groups/test-group/removed-members" },
  { method: "GET", path: "/api/v1/groups/test-group/banned-members" },
  { method: "POST", path: "/api/v1/groups/test-group/members/test-member/action" },
  { method: "GET", path: "/api/v1/groups/test-group/members" },
  { method: "GET", path: "/api/v1/groups/mine" },
  { method: "POST", path: "/api/v1/groups" },
  { method: "POST", path: "/api/v1/me/delete" },
  { method: "GET", path: "/api/v1/me" }
];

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
  const guardCookieSessionRoute = createCookieSessionRouteGuard({
    authenticate,
    sendJson
  });
  const logoutCookieSession = createCookieSessionLogout(pool, authOptions);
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
          return guardCookieSessionRoute(request, response, async ({ user: authenticatedUser }) => {
            return sendJson(response, 200, {
              ok: true,
              user: authenticatedUser,
              method: request.method
            });
          });
        }

        const matrixRoute = PRIVATE_ROUTE_MATRIX.find((route) =>
          route.method === request.method && route.path === request.url
        );
        if (matrixRoute) {
          return guardCookieSessionRoute(request, response, async ({
            user: authenticatedUser,
            sessionExpiresAt
          }) => {
            const responseUser = matrixRoute.path === "/api/v1/me"
              ? { ...authenticatedUser, expiresAt: sessionExpiresAt }
              : authenticatedUser;
            return sendJson(response, 200, {
              ok: true,
              route: matrixRoute.path,
              method: matrixRoute.method,
              user: responseUser
            });
          });
        }

        if (request.url === "/logout" && request.method === "POST") {
          const result = await logoutCookieSession(request);
          if (result.setCookie) response.setHeader("Set-Cookie", result.setCookie);
          return sendJson(response, result.status, result.body);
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
    assert.equal((await mutation.json()).method, "POST");

    assert.equal(PRIVATE_ROUTE_MATRIX.length, 14);
    for (const route of PRIVATE_ROUTE_MATRIX) {
      const headers = { Origin: ORIGIN, Cookie: cookiePair };
      if (route.method === "POST") {
        const denied = await fetch(baseUrl + route.path, {
          method: route.method,
          headers
        });
        assert.equal(denied.status, 403, `Missing CSRF must reject ${route.method} ${route.path}`);
        assert.equal((await denied.json()).error, "csrf_token_required");
      }

      const authorizedHeaders = { ...headers };
      if (route.method === "POST") {
        authorizedHeaders["X-CSRF-Token"] = loginBody.csrfToken;
      }
      const authorized = await fetch(baseUrl + route.path, {
        method: route.method,
        headers: authorizedHeaders
      });
      assert.equal(authorized.status, 200, `Cookie session should authorize ${route.method} ${route.path}`);
      const expectedUser = {
        id: userId,
        firstName: user.firstName,
        username: user.username
      };
      if (route.path === "/api/v1/me") {
        expectedUser.expiresAt = loginBody.expiresAt;
      }
      assert.deepEqual(await authorized.json(), {
        ok: true,
        route: route.path,
        method: route.method,
        user: expectedUser
      });

      const untrusted = await fetch(baseUrl + route.path, {
        method: route.method,
        headers: {
          ...authorizedHeaders,
          Origin: "https://evil.example"
        }
      });
      assert.equal(untrusted.status, 403, `Untrusted Origin must reject ${route.method} ${route.path}`);
      assert.equal(untrusted.headers.get("access-control-allow-origin"), null);
    }

    const logoutWithoutCsrf = await fetch(baseUrl + "/logout", {
      method: "POST",
      headers: { Origin: ORIGIN, Cookie: cookiePair }
    });
    assert.equal(logoutWithoutCsrf.status, 403);
    assert.equal((await logoutWithoutCsrf.json()).error, "csrf_token_required");
    assert.equal(logoutWithoutCsrf.headers.get("set-cookie"), null);

    const logoutFromUntrustedOrigin = await fetch(baseUrl + "/logout", {
      method: "POST",
      headers: {
        Origin: "https://evil.example",
        Cookie: cookiePair,
        "X-CSRF-Token": loginBody.csrfToken
      }
    });
    assert.equal(logoutFromUntrustedOrigin.status, 403);
    assert.equal(logoutFromUntrustedOrigin.headers.get("set-cookie"), null);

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
