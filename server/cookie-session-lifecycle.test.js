import test from "node:test";
import assert from "node:assert/strict";
import { createCsrfToken } from "./csrf-protection.js";
import {
  buildSessionCookieLoginResult,
  buildSessionCookieLogoutHeader
} from "./cookie-session-lifecycle.js";

const token = "A".repeat(43);
const secret = "test-cookie-lifecycle-secret-with-32-bytes-minimum";
const now = Date.parse("2026-12-24T10:00:00.000Z");

test("login cookie Max-Age follows remaining database lifetime", () => {
  const expiresAt = new Date(now + 90_500);
  const result = buildSessionCookieLoginResult(
    { token, expiresAt, expiresIn: 7 * 24 * 60 * 60 },
    { csrfSecret: secret, now }
  );

  assert.match(result.setCookie, /Max-Age=90;/);
  assert.match(result.setCookie, /HttpOnly; Secure; SameSite=None$/);
  assert.equal(result.expiresIn, 90);
  assert.equal(result.expiresAt, expiresAt.toISOString());
  assert.equal(result.csrfToken, createCsrfToken(token, secret));
  assert.match(result.setCookie, new RegExp(`^__Host-bisim_session=${token};`));
  assert.notEqual(result.csrfToken, token);
  assert.equal(Object.hasOwn(result, "token"), false);
});

test("cookie lifetime is capped at seven days even if DB expiry is later", () => {
  const result = buildSessionCookieLoginResult(
    { token, expiresAt: new Date(now + 10 * 24 * 60 * 60 * 1000) },
    { csrfSecret: secret, now }
  );
  assert.match(result.setCookie, /Max-Age=604800;/);
  assert.equal(result.expiresIn, 604800);
});

test("expired or less-than-one-second sessions cannot receive a cookie", () => {
  for (const delta of [0, -1, 999]) {
    assert.throws(
      () => buildSessionCookieLoginResult(
        { token, expiresAt: new Date(now + delta) },
        { csrfSecret: secret, now }
      ),
      /session_expired/
    );
  }
});

test("invalid expiry, token, or CSRF configuration fails closed", () => {
  assert.throws(
    () => buildSessionCookieLoginResult(
      { token, expiresAt: "not-a-date" },
      { csrfSecret: secret, now }
    ),
    /database session expiry/
  );
  assert.throws(
    () => buildSessionCookieLoginResult(
      { token: "bad", expiresAt: new Date(now + 60_000) },
      { csrfSecret: secret, now }
    ),
    /Invalid session token/
  );
  assert.throws(
    () => buildSessionCookieLoginResult(
      { token, expiresAt: new Date(now + 60_000) },
      { csrfSecret: "short", now }
    ),
    /at least 32 bytes/
  );
});

test("logout header clears the same host-only cookie securely", () => {
  const header = buildSessionCookieLogoutHeader();
  assert.match(header, /^__Host-bisim_session=;/);
  assert.match(header, /Path=\//);
  assert.match(header, /Max-Age=0/);
  assert.match(header, /HttpOnly/);
  assert.match(header, /Secure/);
  assert.match(header, /SameSite=None$/);
});

test("same-site cookie policy can be selected explicitly", () => {
  const result = buildSessionCookieLoginResult(
    { token, expiresAt: new Date(now + 60_000) },
    { csrfSecret: secret, sameSite: "Lax", now }
  );
  assert.match(result.setCookie, /SameSite=Lax$/);
  assert.match(buildSessionCookieLogoutHeader({ sameSite: "Strict" }), /SameSite=Strict$/);
});
