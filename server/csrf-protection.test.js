import test from "node:test";
import assert from "node:assert/strict";
import {
  createCsrfToken,
  isAllowedOrigin,
  verifyCsrfToken,
  CSRF_HEADER
} from "./csrf-protection.js";

const sessionToken = "A".repeat(43);
const secret = "test-only-csrf-secret-with-at-least-32-bytes";
const trustedOrigin = "https://mms8665-cloud.github.io";

test("CSRF token is stable for one session and bound to its session token", () => {
  const token = createCsrfToken(sessionToken, secret);
  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(createCsrfToken(sessionToken, secret), token);
  assert.equal(verifyCsrfToken(sessionToken, token, secret), true);
  assert.equal(verifyCsrfToken("B".repeat(43), token, secret), false);
});

test("CSRF verification rejects malformed values and wrong secrets", () => {
  const token = createCsrfToken(sessionToken, secret);
  assert.equal(verifyCsrfToken(sessionToken, "bad", secret), false);
  assert.equal(verifyCsrfToken(sessionToken, token, "different-secret-with-at-least-32-bytes"), false);
  assert.throws(() => createCsrfToken("bad", secret), /Invalid session token/);
  assert.throws(() => createCsrfToken(sessionToken, "short"), /at least 32 bytes/);
  assert.throws(() => verifyCsrfToken(sessionToken, token, "short"), /at least 32 bytes/);
});

test("origin allowlist requires an exact canonical HTTPS origin", () => {
  assert.equal(isAllowedOrigin(trustedOrigin, new Set([trustedOrigin])), true);
  assert.equal(isAllowedOrigin(trustedOrigin, [trustedOrigin]), true);
  assert.equal(isAllowedOrigin("https://mms8665-cloud.github.io.evil.test", [trustedOrigin]), false);
  assert.equal(isAllowedOrigin("https://mms8665-cloud.github.io/", [trustedOrigin]), false);
  assert.equal(isAllowedOrigin("http://mms8665-cloud.github.io", [trustedOrigin]), false);
  assert.equal(isAllowedOrigin("null", [trustedOrigin]), false);
  assert.equal(isAllowedOrigin(undefined, [trustedOrigin]), false);
  assert.equal(isAllowedOrigin(trustedOrigin, null), false);
});

test("CSRF header name is fixed and lowercase for Node header lookup", () => {
  assert.equal(CSRF_HEADER, "x-csrf-token");
});
