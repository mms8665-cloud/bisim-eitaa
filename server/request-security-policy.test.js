import test from "node:test";
import assert from "node:assert/strict";
import { createCsrfToken } from "./csrf-protection.js";
import {
  authorizeCookieHttpRequest,
  countRequestSecurityHeaders,
  evaluateCookieRequestSecurity
} from "./request-security-policy.js";

const origin = "https://mms8665-cloud.github.io";
const allowedOrigins = new Set([origin]);
const sessionToken = "A".repeat(43);
const csrfSecret = "test-only-csrf-secret-with-at-least-32-bytes";
const csrfToken = createCsrfToken(sessionToken, csrfSecret);

function evaluate(overrides = {}) {
  return evaluateCookieRequestSecurity({
    method: "POST",
    origin,
    originHeaderCount: 1,
    csrfToken,
    csrfHeaderCount: 1,
    sessionToken,
    allowedOrigins,
    csrfSecret,
    methodOverrideHeaderCount: 0,
    ...overrides
  });
}

test("state-changing requests require exact Origin, session and valid CSRF token", () => {
  assert.deepEqual(evaluate(), {
    allowed: true, reason: "allowed", requiresCsrf: true
  });
  assert.equal(evaluate({ csrfToken: "wrong" }).reason, "csrf_token_invalid");
  assert.equal(evaluate({ csrfHeaderCount: 0, csrfToken: undefined }).reason, "csrf_token_required");
  assert.equal(evaluate({ sessionToken: undefined }).reason, "session_required");
});

test("safe methods require one trusted Origin but do not require CSRF", () => {
  for (const method of ["GET", "HEAD", "OPTIONS"]) {
    assert.deepEqual(evaluate({
      method, csrfToken: undefined, csrfHeaderCount: 0, sessionToken: undefined
    }), { allowed: true, reason: "allowed", requiresCsrf: false });
  }
});

test("missing, duplicate and untrusted Origin headers fail closed", () => {
  assert.equal(evaluate({ origin: undefined, originHeaderCount: 0 }).reason, "origin_header_invalid");
  assert.equal(evaluate({ originHeaderCount: 2 }).reason, "origin_header_invalid");
  assert.equal(evaluate({ origin: "https://mms8665-cloud.github.io.evil.test" }).reason, "origin_not_allowed");
  assert.equal(evaluate({ origin: "null" }).reason, "origin_not_allowed");
});

test("duplicate CSRF and all method-override headers are rejected", () => {
  assert.equal(evaluate({ csrfHeaderCount: 2 }).reason, "csrf_header_invalid");
  assert.equal(evaluate({ methodOverrideHeaderCount: 1 }).reason, "method_override_not_allowed");
});

test("unknown, lowercase and dangerous methods are rejected", () => {
  assert.equal(evaluate({ method: "TRACE" }).reason, "method_not_allowed");
  assert.equal(evaluate({ method: "get" }).reason, "invalid_method");
  assert.equal(evaluate({ method: "CONNECT" }).reason, "method_not_allowed");
});

test("invalid security configuration fails closed", () => {
  assert.equal(evaluate({ csrfSecret: "short" }).reason, "csrf_not_configured");
  assert.equal(evaluate({ allowedOrigins: null }).reason, "origin_not_allowed");
});

test("raw header counter detects duplicate Origin, CSRF and method override headers", () => {
  assert.deepEqual(countRequestSecurityHeaders([
    "Host", "api.example.test",
    "Origin", origin,
    "origin", origin,
    "X-CSRF-Token", csrfToken,
    "x-csrf-token", csrfToken,
    "X-HTTP-Method-Override", "DELETE"
  ]), {
    originHeaderCount: 2,
    csrfHeaderCount: 2,
    cookieHeaderCount: 0,
    methodOverrideHeaderCount: 1
  });
});

test("raw header counter fails closed on malformed input", () => {
  assert.equal(countRequestSecurityHeaders(null), null);
  assert.equal(countRequestSecurityHeaders(["Origin"]), null);
  assert.equal(countRequestSecurityHeaders(["Origin", 42]), null);
});


test("HTTP adapter requires exactly one valid session cookie", () => {
  const request = {
    method: "POST",
    rawHeaders: ["Origin", origin, "Cookie", `__Host-bisim_session=${sessionToken}`, "X-CSRF-Token", csrfToken],
    headers: { origin, cookie: `__Host-bisim_session=${sessionToken}`, "x-csrf-token": csrfToken }
  };
  assert.deepEqual(authorizeCookieHttpRequest(request, { allowedOrigins, csrfSecret }), {
    allowed: true, reason: "allowed", requiresCsrf: true, sessionToken
  });
});

test("HTTP adapter rejects missing or duplicate cookie headers and invalid cookies", () => {
  const base = {
    method: "GET",
    rawHeaders: ["Origin", origin, "Cookie", `__Host-bisim_session=${sessionToken}`],
    headers: { origin, cookie: `__Host-bisim_session=${sessionToken}` }
  };
  assert.equal(authorizeCookieHttpRequest({ ...base, rawHeaders: ["Origin", origin] }, { allowedOrigins, csrfSecret }).reason, "cookie_header_invalid");
  assert.equal(authorizeCookieHttpRequest({ ...base, rawHeaders: [...base.rawHeaders, "Cookie", `__Host-bisim_session=${sessionToken}`] }, { allowedOrigins, csrfSecret }).reason, "cookie_header_invalid");
  assert.equal(authorizeCookieHttpRequest({ ...base, headers: { ...base.headers, cookie: "__Host-bisim_session=bad" } }, { allowedOrigins, csrfSecret }).reason, "session_required");
  assert.equal(authorizeCookieHttpRequest(null, { allowedOrigins, csrfSecret }).reason, "invalid_request");
});
