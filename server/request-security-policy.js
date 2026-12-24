import { isAllowedOrigin, verifyCsrfToken } from "./csrf-protection.js";
import { readSessionCookie } from "./session-cookie.js";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const STATE_CHANGING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const SESSION_TOKEN_PATTERN = /^[A-Za-z0-9_-]{40,128}$/;

function countIsValid(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

/**
 * Evaluates the security preconditions for a future cookie-authenticated
 * browser request. This module deliberately does not read HTTP requests,
 * authenticate users, emit CORS headers, or change the current Bearer flow.
 *
 * The HTTP adapter must derive header counts from request.rawHeaders so
 * duplicate Origin/CSRF/method-override headers cannot be hidden by Node's
 * normalized request.headers object.
 */
export function evaluateCookieRequestSecurity({
  method,
  origin,
  originHeaderCount,
  csrfToken,
  csrfHeaderCount,
  sessionToken,
  allowedOrigins,
  csrfSecret,
  methodOverrideHeaderCount = 0
}) {
  if (typeof method !== "string" || method !== method.toUpperCase()) {
    return { allowed: false, reason: "invalid_method" };
  }

  if (!SAFE_METHODS.has(method) && !STATE_CHANGING_METHODS.has(method)) {
    return { allowed: false, reason: "method_not_allowed" };
  }

  if (!countIsValid(originHeaderCount) || originHeaderCount !== 1) {
    return { allowed: false, reason: "origin_header_invalid" };
  }

  if (!countIsValid(methodOverrideHeaderCount) || methodOverrideHeaderCount !== 0) {
    return { allowed: false, reason: "method_override_not_allowed" };
  }

  if (!isAllowedOrigin(origin, allowedOrigins)) {
    return { allowed: false, reason: "origin_not_allowed" };
  }

  if (!countIsValid(csrfHeaderCount) || csrfHeaderCount > 1) {
    return { allowed: false, reason: "csrf_header_invalid" };
  }

  if (SAFE_METHODS.has(method)) {
    return { allowed: true, reason: "allowed", requiresCsrf: false };
  }

  if (csrfHeaderCount !== 1 || typeof csrfToken !== "string") {
    return { allowed: false, reason: "csrf_token_required" };
  }

  if (typeof sessionToken !== "string" || !SESSION_TOKEN_PATTERN.test(sessionToken)) {
    return { allowed: false, reason: "session_required" };
  }

  if (typeof csrfSecret !== "string" || Buffer.byteLength(csrfSecret, "utf8") < 32) {
    return { allowed: false, reason: "csrf_not_configured" };
  }

  let valid;
  try {
    valid = verifyCsrfToken(sessionToken, csrfToken, csrfSecret);
  } catch {
    return { allowed: false, reason: "csrf_not_configured" };
  }

  if (!valid) {
    return { allowed: false, reason: "csrf_token_invalid" };
  }

  return { allowed: true, reason: "allowed", requiresCsrf: true };
}

/**
 * Counts security-sensitive headers from Node's rawHeaders name/value pairs.
 * Returns null for malformed input so callers can fail closed.
 */
export function countRequestSecurityHeaders(rawHeaders) {
  if (!Array.isArray(rawHeaders) || rawHeaders.length % 2 !== 0 ||
      rawHeaders.some((value) => typeof value !== "string")) {
    return null;
  }

  let originHeaderCount = 0;
  let csrfHeaderCount = 0;
  let cookieHeaderCount = 0;
  let methodOverrideHeaderCount = 0;
  const methodOverrideNames = new Set([
    "x-http-method-override",
    "x-http-method",
    "x-method-override"
  ]);

  for (let index = 0; index < rawHeaders.length; index += 2) {
    const name = rawHeaders[index].toLowerCase();
    if (name === "origin") originHeaderCount += 1;
    if (name === "x-csrf-token") csrfHeaderCount += 1;
    if (name === "cookie") cookieHeaderCount += 1;
    if (methodOverrideNames.has(name)) methodOverrideHeaderCount += 1;
  }

  return { originHeaderCount, csrfHeaderCount, cookieHeaderCount, methodOverrideHeaderCount };
}


/**
 * Evaluates a Node.js IncomingMessage before a future cookie-authenticated
 * route uses the session. This is intentionally not wired into server.js.
 * The caller must still resolve sessionToken through findSessionUser().
 */
export function authorizeCookieHttpRequest(request, {
  allowedOrigins,
  csrfSecret
} = {}) {
  if (!request || typeof request !== "object" ||
      typeof request.method !== "string" ||
      !request.headers || typeof request.headers !== "object") {
    return { allowed: false, reason: "invalid_request" };
  }

  const counts = countRequestSecurityHeaders(request.rawHeaders);
  if (!counts) {
    return { allowed: false, reason: "request_headers_invalid" };
  }

  if (counts.cookieHeaderCount !== 1 || typeof request.headers.cookie !== "string") {
    return { allowed: false, reason: "cookie_header_invalid" };
  }

  const sessionToken = readSessionCookie(request.headers.cookie);
  if (!sessionToken) {
    return { allowed: false, reason: "session_required" };
  }

  const origin = counts.originHeaderCount === 1
    ? request.headers.origin
    : undefined;
  const csrfToken = counts.csrfHeaderCount === 1
    ? request.headers["x-csrf-token"]
    : undefined;

  const decision = evaluateCookieRequestSecurity({
    method: request.method,
    origin,
    originHeaderCount: counts.originHeaderCount,
    csrfToken,
    csrfHeaderCount: counts.csrfHeaderCount,
    sessionToken,
    allowedOrigins,
    csrfSecret,
    methodOverrideHeaderCount: counts.methodOverrideHeaderCount
  });

  if (!decision.allowed) return decision;
  return { ...decision, sessionToken };
}
