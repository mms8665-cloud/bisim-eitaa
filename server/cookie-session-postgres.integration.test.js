import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { createDatabasePool } from "./database.js";
import { runMigrations } from "./migrations-runner.js";
import {
  createSessionInDatabase,
  hashSessionToken,
  revokeSession
} from "./sessions-repository.js";
import { buildSessionCookieLoginResult } from "./cookie-session-lifecycle.js";
import { createCookieSessionAuthenticator } from "./cookie-session-auth.js";

const enabled = Boolean(process.env.DATABASE_URL);
const ORIGIN = "https://mms8665-cloud.github.io";
const CSRF_SECRET = "postgres-cookie-session-test-secret-at-least-32-bytes";

function createTestUserId() {
  return String(crypto.randomBytes(6).readUIntBE(0, 6) + 1);
}

test("PostgreSQL cookie-session integration: real DB session, HttpOnly cookie contract, CSRF and revocation", {
  skip: !enabled
}, async () => {
  const pool = await createDatabasePool({
    databaseUrl: process.env.DATABASE_URL,
    sslMode: "disable"
  });
  const userId = createTestUserId();
  const user = {
    id: userId,
    firstName: "Cookie Session Integration",
    username: "cookie_session_test"
  };
  let session;

  try {
    await runMigrations(pool);
    session = await createSessionInDatabase(pool, user);
    assert.equal(session.isNewUser, true);
    assert.match(session.token, /^[A-Za-z0-9_-]{43}$/);

    const login = buildSessionCookieLoginResult(session, {
      csrfSecret: CSRF_SECRET
    });
    assert.match(
      login.setCookie,
      /^__Host-bisim_session=[A-Za-z0-9_-]{43}; Path=\/; Max-Age=\d+; HttpOnly; Secure; SameSite=None$/
    );
    assert.equal(login.expiresIn <= session.expiresIn, true);
    assert.equal(login.expiresIn > 0, true);
    assert.equal(Object.hasOwn(login, "token"), false);
    assert.notEqual(login.csrfToken, session.token);

    const stored = await pool.query(
      "SELECT token_hash FROM user_sessions WHERE eitaa_user_id = $1",
      [userId]
    );
    assert.equal(stored.rowCount, 1);
    assert.equal(stored.rows[0].token_hash, hashSessionToken(session.token));
    assert.notEqual(stored.rows[0].token_hash, session.token);

    const cookiePair = login.setCookie.split(";")[0];
    const authenticate = createCookieSessionAuthenticator(pool, {
      allowedOrigins: new Set([ORIGIN]),
      csrfSecret: CSRF_SECRET
    });

    const getRequest = {
      method: "GET",
      headers: {
        origin: ORIGIN,
        cookie: cookiePair
      },
      rawHeaders: ["Origin", ORIGIN, "Cookie", cookiePair]
    };
    const authenticatedGet = await authenticate(getRequest);
    assert.equal(authenticatedGet.ok, true);
    assert.deepEqual(authenticatedGet.user, {
      id: userId,
      firstName: user.firstName,
      username: user.username
    });
    assert.equal(Object.hasOwn(authenticatedGet, "sessionToken"), false);

    const postRequest = {
      method: "POST",
      headers: {
        origin: ORIGIN,
        cookie: cookiePair,
        "x-csrf-token": login.csrfToken
      },
      rawHeaders: [
        "Origin", ORIGIN,
        "Cookie", cookiePair,
        "X-CSRF-Token", login.csrfToken
      ]
    };
    const authenticatedPost = await authenticate(postRequest);
    assert.equal(authenticatedPost.ok, true);
    assert.equal(authenticatedPost.requiresCsrf, true);

    const missingCsrf = await authenticate({
      method: "POST",
      headers: { origin: ORIGIN, cookie: cookiePair },
      rawHeaders: ["Origin", ORIGIN, "Cookie", cookiePair]
    });
    assert.equal(missingCsrf.ok, false);
    assert.equal(missingCsrf.status, 403);
    assert.equal(missingCsrf.error, "csrf_token_required");

    assert.equal(await revokeSession(pool, session.token), true);
    const afterRevocation = await authenticate(getRequest);
    assert.equal(afterRevocation.ok, false);
    assert.equal(afterRevocation.status, 401);
    assert.equal(afterRevocation.error, "session_invalid_or_expired");
  } finally {
    await pool.query("DELETE FROM user_sessions WHERE eitaa_user_id = $1", [userId]).catch(() => {});
    await pool.query("DELETE FROM users WHERE eitaa_user_id = $1", [userId]).catch(() => {});
    await pool.end();
  }
});
