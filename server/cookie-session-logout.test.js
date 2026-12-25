import test from "node:test";
import assert from "node:assert/strict";
import { hashSessionToken } from "./sessions-repository.js";
import { createCsrfToken } from "./csrf-protection.js";
import { createCookieSessionLogout } from "./cookie-session-logout.js";

const origin = "https://mms8665-cloud.github.io";
const allowedOrigins = new Set([origin]);
const sessionToken = "A".repeat(43);
const csrfSecret = "cookie-logout-test-secret-with-at-least-32-bytes";
const csrfToken = createCsrfToken(sessionToken, csrfSecret);
const cookie = `__Host-bisim_session=${sessionToken}`;

function makeRequest(method = "POST", {
  originValue = origin,
  includeCsrf = true,
  csrfValue = csrfToken,
  cookieValue = cookie
} = {}) {
  const headers = { origin: originValue, cookie: cookieValue };
  const rawHeaders = ["origin", originValue, "cookie", cookieValue];
  if (includeCsrf) {
    headers["x-csrf-token"] = csrfValue;
    rawHeaders.push("x-csrf-token", csrfValue);
  }
  return { method, headers, rawHeaders };
}

function mockPool({ fail = false } = {}) {
  return {
    calls: [],
    async query(sql, values) {
      this.calls.push({ sql, values });
      if (fail) throw new Error("database detail must not escape");
      return { rows: [], rowCount: 1 };
    }
  };
}

test("factory validates its database pool and SameSite policy", () => {
  assert.throws(() => createCookieSessionLogout(null), /database query pool/);
  assert.throws(() => createCookieSessionLogout({}), /database query pool/);
  assert.throws(() => createCookieSessionLogout(mockPool(), {
    sameSite: "Invalid"
  }), /SameSite/);
});

test("valid logout revokes the hashed session and returns a secure clearing cookie", async () => {
  const pool = mockPool();
  const logout = createCookieSessionLogout(pool, { allowedOrigins, csrfSecret });
  const result = await logout(makeRequest());

  assert.equal(result.status, 200);
  assert.deepEqual(result.body, { ok: true, loggedOut: true });
  assert.match(result.setCookie, /^__Host-bisim_session=;/);
  assert.match(result.setCookie, /Path=\//);
  assert.match(result.setCookie, /Max-Age=0/);
  assert.match(result.setCookie, /HttpOnly/);
  assert.match(result.setCookie, /Secure/);
  assert.match(result.setCookie, /SameSite=None$/);
  assert.equal(pool.calls.length, 1);
  assert.deepEqual(pool.calls[0].values, [hashSessionToken(sessionToken)]);
  assert.equal(JSON.stringify(result).includes(sessionToken), false);
});

test("missing or invalid CSRF and untrusted Origin fail before database access", async () => {
  const pool = mockPool();
  const logout = createCookieSessionLogout(pool, { allowedOrigins, csrfSecret });

  assert.deepEqual(await logout(makeRequest("POST", { includeCsrf: false })), {
    status: 403,
    body: { ok: false, error: "csrf_token_required" }
  });
  assert.deepEqual(await logout(makeRequest("POST", { csrfValue: "invalid" })), {
    status: 403,
    body: { ok: false, error: "csrf_token_invalid" }
  });
  assert.deepEqual(await logout(makeRequest("POST", {
    originValue: "https://attacker.example"
  })), {
    status: 403,
    body: { ok: false, error: "origin_not_allowed" }
  });
  assert.equal(pool.calls.length, 0);
});

test("non-POST requests cannot revoke a session", async () => {
  const pool = mockPool();
  const logout = createCookieSessionLogout(pool, { allowedOrigins, csrfSecret });
  assert.deepEqual(await logout(makeRequest("GET")), {
    status: 405,
    body: { ok: false, error: "method_not_allowed" }
  });
  assert.equal(pool.calls.length, 0);
});

test("database failure does not claim logout or clear the cookie", async () => {
  const pool = mockPool({ fail: true });
  const logout = createCookieSessionLogout(pool, { allowedOrigins, csrfSecret });
  const result = await logout(makeRequest());
  assert.deepEqual(result, {
    status: 503,
    body: { ok: false, error: "session_logout_failed" }
  });
});
