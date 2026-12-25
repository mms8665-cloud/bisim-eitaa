import test from "node:test";
import assert from "node:assert/strict";
import { hashSessionToken } from "./sessions-repository.js";
import { createCsrfToken } from "./csrf-protection.js";
import { createCookieSessionAuthenticator } from "./cookie-session-auth.js";

const origin = "https://mms8665-cloud.github.io";
const allowedOrigins = new Set([origin]);
const sessionToken = "A".repeat(43);
const csrfSecret = "test-only-csrf-secret-with-at-least-32-bytes";
const csrfToken = createCsrfToken(sessionToken, csrfSecret);
const cookie = `__Host-bisim_session=${sessionToken}`;

function request(method = "GET", { withCsrf = false, headers = {}, rawHeaders } = {}) {
  const values = {
    origin,
    cookie,
    ...(withCsrf ? { "x-csrf-token": csrfToken } : {}),
    ...headers
  };
  const pairs = rawHeaders || Object.entries(values).flatMap(([name, value]) => [name, value]);
  return { method, headers: values, rawHeaders: pairs };
}

function poolReturning(row) {
  return {
    calls: [],
    async query(sql, values) {
      this.calls.push({ sql, values });
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
  };
}

test("factory rejects a missing database query pool", () => {
  assert.throws(() => createCookieSessionAuthenticator(null), /database query pool/);
  assert.throws(() => createCookieSessionAuthenticator({}), /database query pool/);
});

test("valid cookie request resolves the DB session and returns only user data", async () => {
  const pool = poolReturning({
    id: "eitaa-123",
    firstName: "Test User",
    username: "test_user",
    expiresAt: new Date("2027-01-01T00:00:00.000Z")
  });
  const authenticate = createCookieSessionAuthenticator(pool, { allowedOrigins, csrfSecret });
  const result = await authenticate(request());

  assert.equal(result.ok, true);
  assert.deepEqual(result.user, {
    id: "eitaa-123",
    firstName: "Test User",
    username: "test_user"
  });
  assert.equal(result.expiresAt.toISOString(), "2027-01-01T00:00:00.000Z");
  assert.equal(result.requiresCsrf, false);
  assert.equal(pool.calls.length, 1);
  assert.deepEqual(pool.calls[0].values, [hashSessionToken(sessionToken)]);
  assert.equal(JSON.stringify(result).includes(sessionToken), false);
});

test("state-changing cookie request requires and accepts a session-bound CSRF token", async () => {
  const pool = poolReturning({
    id: "eitaa-123", firstName: "Test User", username: null,
    expiresAt: new Date("2027-01-01T00:00:00.000Z")
  });
  const authenticate = createCookieSessionAuthenticator(pool, { allowedOrigins, csrfSecret });

  const missing = await authenticate(request("POST"));
  assert.deepEqual(missing, {
    ok: false, status: 403, error: "csrf_token_required"
  });
  assert.equal(pool.calls.length, 0);

  const accepted = await authenticate(request("POST", { withCsrf: true }));
  assert.equal(accepted.ok, true);
  assert.equal(accepted.requiresCsrf, true);
  assert.equal(pool.calls.length, 1);
});

test("invalid or expired database session is rejected", async () => {
  const pool = poolReturning(null);
  const authenticate = createCookieSessionAuthenticator(pool, { allowedOrigins, csrfSecret });
  assert.deepEqual(await authenticate(request()), {
    ok: false, status: 401, error: "session_invalid_or_expired"
  });
});

test("untrusted Origin is rejected before database access", async () => {
  const pool = poolReturning({ id: "eitaa-123", firstName: "User", username: null, expiresAt: new Date() });
  const authenticate = createCookieSessionAuthenticator(pool, { allowedOrigins, csrfSecret });
  const result = await authenticate(request("GET", {
    headers: { origin: "https://attacker.example" }
  }));
  assert.deepEqual(result, { ok: false, status: 403, error: "origin_not_allowed" });
  assert.equal(pool.calls.length, 0);
});

test("database errors are converted to a generic unavailable result", async () => {
  const pool = { async query() { throw new Error("sensitive database detail"); } };
  const authenticate = createCookieSessionAuthenticator(pool, { allowedOrigins, csrfSecret });
  assert.deepEqual(await authenticate(request()), {
    ok: false, status: 503, error: "session_lookup_failed"
  });
});

test("malformed session rows fail closed", async () => {
  const invalidRows = [
    { id: 123, firstName: "User", username: null, expiresAt: new Date() },
    { id: "", firstName: "User", username: null, expiresAt: new Date() },
    { id: "   ", firstName: "User", username: null, expiresAt: new Date() },
    { id: "x".repeat(129), firstName: "User", username: null, expiresAt: new Date() },
    { id: "eitaa-123", firstName: 123, username: null, expiresAt: new Date() },
    { id: "eitaa-123", firstName: "User", username: 42, expiresAt: new Date() },
    { id: "eitaa-123", firstName: "User", username: null, expiresAt: "not-a-date" }
  ];
  for (const row of invalidRows) {
    const authenticate = createCookieSessionAuthenticator(poolReturning(row), { allowedOrigins, csrfSecret });
    assert.deepEqual(await authenticate(request()), {
      ok: false, status: 503, error: "session_record_invalid"
    });
  }
});

test("missing CSRF configuration fails closed for state-changing requests", async () => {
  const pool = poolReturning({ id: "eitaa-123", firstName: "User", username: null, expiresAt: new Date() });
  const authenticate = createCookieSessionAuthenticator(pool, { allowedOrigins });
  assert.deepEqual(await authenticate(request("POST", { withCsrf: true })), {
    ok: false, status: 503, error: "csrf_not_configured"
  });
  assert.equal(pool.calls.length, 0);
});
