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
import {
  createSessionInDatabase,
  hashSessionToken,
  revokeSession
} from "./sessions-repository.js";

const ORIGIN = "https://mms8665-cloud.github.io";
const CSRF_SECRET = "integration-test-secret-with-at-least-32-bytes";

function createMemoryPool() {
  const sessions = new Map();
  const users = new Map();
  const pool = {
    sessions,
    users,
    async connect() {
      return {
        async query(sql, values = []) {
          if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") {
            return { rows: [], rowCount: 0 };
          }
          if (sql.includes("INSERT INTO users")) {
            const [id, firstName, username] = values;
            const isNew = !users.has(id);
            users.set(id, { id, firstName, username, welcomeMessageStatus: "pending" });
            return { rows: isNew ? [{ eitaa_user_id: id }] : [], rowCount: isNew ? 1 : 0 };
          }
          if (sql.includes("SELECT welcome_message_status")) {
            const user = users.get(values[0]);
            return {
              rows: user ? [{ welcome_message_status: user.welcomeMessageStatus }] : [],
              rowCount: user ? 1 : 0
            };
          }
          if (sql.includes("INSERT INTO user_sessions")) {
            const [tokenHash, userId] = values;
            const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
            sessions.set(tokenHash, { userId, expiresAt, revoked: false });
            return { rows: [{ expires_at: expiresAt }], rowCount: 1 };
          }
          throw new Error("unexpected_transaction_query");
        },
        release() {}
      };
    },
    async query(sql, values = []) {
      if (sql.includes("FROM user_sessions s") && sql.includes("JOIN users u")) {
        const session = sessions.get(values[0]);
        if (!session || session.revoked || session.expiresAt <= new Date()) {
          return { rows: [], rowCount: 0 };
        }
        const user = users.get(session.userId);
        return {
          rows: [{
            id: user.id,
            firstName: user.firstName,
            username: user.username,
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
  return pool;
}

function request({ method = "GET", cookie, csrfToken } = {}) {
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
  return { method, headers, rawHeaders };
}

test("database session creation, cookie login, CORS, authentication and logout compose safely", async () => {
  const pool = createMemoryPool();
  const session = await createSessionInDatabase(pool, {
    id: "eitaa-user-123",
    firstName: "Test User",
    username: "test_user"
  });
  assert.equal(session.isNewUser, true);
  assert.equal(typeof session.token, "string");
  assert.equal(session.token.length, 43);

  const login = buildSessionCookieLoginResult(session, {
    csrfSecret: CSRF_SECRET
  });
  assert.match(login.setCookie, /^__Host-bisim_session=/);
  assert.match(login.setCookie, /HttpOnly/);
  assert.match(login.setCookie, /Secure/);
  assert.match(login.setCookie, /SameSite=None/);
  assert.equal(login.expiresIn <= session.expiresIn, true);
  assert.equal(login.expiresIn > 0, true);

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
  assert.equal(evaluateCredentialedCorsRequest(postRequest, corsOptions).allowed, true);
  const authenticated = await authenticate(postRequest);
  assert.equal(authenticated.ok, true);
  assert.deepEqual(authenticated.user, {
    id: "eitaa-user-123",
    firstName: "Test User",
    username: "test_user"
  });
  assert.equal(Object.hasOwn(authenticated, "sessionToken"), false);

  assert.equal(await revokeSession(pool, session.token), true);
  const afterLogout = await authenticate(request({ cookie }));
  assert.equal(afterLogout.ok, false);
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
  const cookie = `__Host-bisim_session=${"A".repeat(43)}`;
  const result = await authenticate({
    method: "GET",
    headers: { origin: "https://evil.example", cookie },
    rawHeaders: ["Origin", "https://evil.example", "Cookie", cookie]
  });
  assert.equal(result.ok, false);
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
  const cookie = `__Host-bisim_session=${"A".repeat(43)}`;
  const result = await authenticate(request({ method: "POST", cookie }));
  assert.equal(result.ok, false);
  assert.equal(result.status, 403);
  assert.equal(queryCount, 0);
});
