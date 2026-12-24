import test from "node:test";
import assert from "node:assert/strict";
import {
  createCookieSessionAuthenticator
} from "./cookie-session-auth.js";
import {
  buildSessionCookieLoginResult,
  buildSessionCookieLogoutHeader
} from "./cookie-session-lifecycle.js";
import { evaluateCredentialedCorsRequest } from "./credentialed-cors-policy.js";
import { hashSessionToken, revokeSession } from "./sessions-repository.js";

const ORIGIN = "https://mms8665-cloud.github.io";
const CSRF_SECRET = "integration-test-secret-with-at-least-32-bytes";
const SESSION_TOKEN = "A".repeat(43);

function createMemoryPool() {
  const sessions = new Map();
  return {
    sessions,
    async query(sql, values) {
      if (sql.includes("FROM user_sessions s") && sql.includes("JOIN users u")) {
        const session = sessions.get(values[0]);
        if (!session || session.revoked || session.expiresAt <= new Date()) {
          return { rows: [], rowCount: 0 };
        }
        return {
          rows: [{
            id: "eitaa-user-123",
            firstName: "Test User",
            username: "test_user",
            expiresAt: session.expiresAt
          }],
          rowCount: 1
        };
      }
      if (sql.includes("UPDATE user_sessions") && sql.includes("SET revoked_at")) {
        const session = sessions.get(values[0]);
        if (!session || session.revoked) return { rows: [], rowCount: 0 };
        session.revoked = true;
        return { rows: [{ token_hash: values[0] }], rowCount: 1 };
      }
      throw new Error("unexpected_test_query");
    }
  };
}

function request({ method = "GET", cookie, csrfToken, extraHeaders = [] } = {}) {
  const rawHeaders = ["Origin", ORIGIN];
  const headers = { origin: ORIGIN };
  if (cookie !== undefined) {
    rawHeaders.push("Cookie", cookie);
    headers.cookie = cookie;
  }
  if (csrfToken !== undefined) {
    rawHeaders.push("X-CSRF-Token", csrfToken);
    headers["x-csrf-token"] = csrfToken;
  }
  for (const [name, value] of extraHeaders) {
    rawHeaders.push(name, value);
    headers[name.toLowerCase()] = value;
  }
  return { method, headers, rawHeaders };
}

test("cookie login, credentialed CORS, authenticated request and logout compose safely", async () => {
  const pool = createMemoryPool();
  const expiresAt = new Date(Date.now() + 5 * 60_000);
  pool.sessions.set(hashSessionToken(SESSION_TOKEN), {
    expiresAt,
    revoked: false
  });

  const login = buildSessionCookieLoginResult({
    token: SESSION_TOKEN,
    expiresAt
  }, { csrfSecret: CSRF_SECRET });

  assert.match(login.setCookie, /^__Host-bisim_session=/);
  assert.match(login.setCookie, /HttpOnly/);
  assert.match(login.setCookie, /Secure/);
  assert.match(login.setCookie, /SameSite=None/);
  assert.doesNotMatch(login.csrfToken, new RegExp(SESSION_TOKEN));
  assert.equal(login.expiresIn <= 300, true);

  const cookie = login.setCookie.split(";")[0];
  const corsOptions = { allowedOrigins: new Set([ORIGIN]) };
  const authenticate = createCookieSessionAuthenticator(pool, {
    allowedOrigins: new Set([ORIGIN]),
    csrfSecret: CSRF_SECRET
  });

  const preflight = evaluateCredentialedCorsRequest({
    method: "OPTIONS",
    headers: {
      origin: ORIGIN,
      "access-control-request-method": "POST",
      "access-control-request-headers": "content-type, x-csrf-token"
    },
    rawHeaders: [
      "Origin", ORIGIN,
      "Access-Control-Request-Method", "POST",
      "Access-Control-Request-Headers", "content-type, x-csrf-token"
    ]
  }, corsOptions);
  assert.equal(preflight.allowed, true);
  assert.equal(preflight.preflight, true);
  assert.equal(preflight.headers["Access-Control-Allow-Credentials"], "true");
  assert.equal(preflight.headers["Access-Control-Allow-Origin"], ORIGIN);

  const postRequest = request({
    method: "POST",
    cookie,
    csrfToken: login.csrfToken
  });
  const cors = evaluateCredentialedCorsRequest(postRequest, corsOptions);
  assert.equal(cors.allowed, true);
  const authenticated = await authenticate(postRequest);
  assert.equal(authenticated.authenticated, true);
  assert.deepEqual(authenticated.user, {
    id: "eitaa-user-123",
    firstName: "Test User",
    username: "test_user"
  });
  assert.equal(Object.hasOwn(authenticated, "sessionToken"), false);

  const sessionToken = cookie.match(/^__Host-bisim_session=([A-Za-z0-9_-]+)$/)?.[1];
  assert.equal(sessionToken, SESSION_TOKEN);
  const revoked = await revokeSession(pool, sessionToken);
  assert.equal(revoked, true);

  const afterLogout = await authenticate(request({ cookie }));
  assert.equal(afterLogout.authenticated, false);
  assert.equal(afterLogout.status, 401);

  const clearCookie = buildSessionCookieLogoutHeader();
  assert.match(clearCookie, /^__Host-bisim_session=/);
  assert.match(clearCookie, /Max-Age=0/);
  assert.match(clearCookie, /HttpOnly/);
  assert.match(clearCookie, /Secure/);
  assert.match(clearCookie, /SameSite=None/);
});

test("cookie authentication rejects an untrusted origin before looking up the session", async () => {
  let queryCount = 0;
  const pool = {
    async query() {
      queryCount += 1;
      return { rows: [], rowCount: 0 };
    }
  };
  const authenticate = createCookieSessionAuthenticator(pool, {
    allowedOrigins: new Set([ORIGIN]),
    csrfSecret: CSRF_SECRET
  });
  const cookie = `__Host-bisim_session=${SESSION_TOKEN}`;
  const result = await authenticate({
    method: "GET",
    headers: { origin: "https://evil.example", cookie },
    rawHeaders: ["Origin", "https://evil.example", "Cookie", cookie]
  });
  assert.equal(result.authenticated, false);
  assert.equal(result.status, 403);
  assert.equal(queryCount, 0);
});

test("cookie authentication rejects state-changing requests without CSRF", async () => {
  let queryCount = 0;
  const pool = {
    async query() {
      queryCount += 1;
      return { rows: [], rowCount: 0 };
    }
  };
  const authenticate = createCookieSessionAuthenticator(pool, {
    allowedOrigins: new Set([ORIGIN]),
    csrfSecret: CSRF_SECRET
  });
  const cookie = `__Host-bisim_session=${SESSION_TOKEN}`;
  const result = await authenticate(request({ method: "POST", cookie }));
  assert.equal(result.authenticated, false);
  assert.equal(result.status, 403);
  assert.equal(queryCount, 0);
});
