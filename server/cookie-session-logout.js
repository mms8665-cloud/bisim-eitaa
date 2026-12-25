import { authorizeCookieHttpRequest } from "./request-security-policy.js";
import { revokeSession } from "./sessions-repository.js";
import { buildSessionCookieLogoutHeader } from "./cookie-session-lifecycle.js";

const SAME_SITE_VALUES = new Set(["Strict", "Lax", "None"]);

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

/**
 * Creates an idempotent cookie-session logout operation.
 * Origin, cookie and session-bound CSRF checks run before database access.
 * The database session is revoked before the caller clears the browser cookie.
 * This helper is not mounted in server.js until the complete cookie migration.
 */
export function createCookieSessionLogout(pool, {
  allowedOrigins,
  csrfSecret,
  sameSite = "None"
} = {}) {
  if (!pool || typeof pool.query !== "function") {
    throw new TypeError("A database query pool is required");
  }
  if (!SAME_SITE_VALUES.has(sameSite)) {
    throw new TypeError("Invalid SameSite policy");
  }

  return async function logoutCookieSession(request) {
    if (!request || request.method !== "POST") {
      return {
        status: 405,
        body: { ok: false, error: "method_not_allowed" }
      };
    }

    const policy = authorizeCookieHttpRequest(request, {
      allowedOrigins,
      csrfSecret
    });
    if (!policy.allowed) {
      return {
        status: policyFailureStatus(policy.reason),
        body: { ok: false, error: policy.reason }
      };
    }

    try {
      // Preserve idempotent logout behavior: an already-revoked or unknown
      // well-formed session still receives a cleared cookie and success.
      await revokeSession(pool, policy.sessionToken);
      return {
        status: 200,
        setCookie: buildSessionCookieLogoutHeader({ sameSite }),
        body: { ok: true, loggedOut: true }
      };
    } catch {
      return {
        status: 503,
        body: { ok: false, error: "session_logout_failed" }
      };
    }
  };
}
