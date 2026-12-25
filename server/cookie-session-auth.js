import { findSessionUser } from "./sessions-repository.js";
import { authorizeCookieHttpRequest } from "./request-security-policy.js";

function policyFailureStatus(reason) {
  if (reason === "method_not_allowed") return 405;
  if (reason === "csrf_not_configured") return 503;
  if (reason === "invalid_request" || reason === "request_headers_invalid" ||
      reason === "invalid_method" || reason === "origin_header_invalid" ||
      reason === "csrf_header_invalid" || reason === "method_override_not_allowed") return 400;
  if (reason === "origin_not_allowed" || reason === "csrf_token_required" ||
      reason === "csrf_token_invalid") return 403;
  return 401;
}

function isValidSessionUser(user) {
  if (!user || typeof user.id !== "string" || !user.id.trim() || user.id.length > 128 ||
      typeof user.firstName !== "string" || user.firstName.length > 128 ||
      !(user.username === null || typeof user.username === "string") ||
      (typeof user.username === "string" && user.username.length > 64)) {
    return false;
  }

  const expiry = user.expiresAt instanceof Date
    ? user.expiresAt.getTime()
    : typeof user.expiresAt === "string"
      ? Date.parse(user.expiresAt)
      : Number.NaN;
  return Number.isFinite(expiry);
}

/**
 * Creates an isolated cookie-session authenticator for future HTTP routes.
 * It validates request Origin/CSRF/cookie policy, then resolves the cookie
 * token against the database. The raw token is never returned to the caller.
 *
 * This adapter intentionally does not issue/clear cookies, emit CORS headers,
 * or modify the active Bearer authentication flow.
 */
export function createCookieSessionAuthenticator(pool, {
  allowedOrigins,
  csrfSecret
} = {}) {
  if (!pool || typeof pool.query !== "function") {
    throw new TypeError("A database query pool is required");
  }

  return async function authenticateCookieRequest(request) {
    const policy = authorizeCookieHttpRequest(request, {
      allowedOrigins,
      csrfSecret
    });

    if (!policy.allowed) {
      return {
        ok: false,
        status: policyFailureStatus(policy.reason),
        error: policy.reason
      };
    }

    let user;
    try {
      user = await findSessionUser(pool, policy.sessionToken);
    } catch {
      return { ok: false, status: 503, error: "session_lookup_failed" };
    }

    if (!user) {
      return { ok: false, status: 401, error: "session_invalid_or_expired" };
    }

    if (!isValidSessionUser(user)) {
      return { ok: false, status: 503, error: "session_record_invalid" };
    }

    return {
      ok: true,
      user: {
        id: user.id,
        firstName: user.firstName,
        username: user.username
      },
      expiresAt: user.expiresAt,
      requiresCsrf: policy.requiresCsrf
    };
  };
}
