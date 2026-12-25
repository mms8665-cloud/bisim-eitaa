const FAILURE_STATUSES = new Set([400, 401, 403, 405, 503]);

function safeFailure(result) {
  const status = FAILURE_STATUSES.has(result?.status) ? result.status : 401;
  const error = typeof result?.error === "string" &&
    /^[a-z0-9_]{1,64}$/.test(result.error)
    ? result.error
    : "session_required";
  return { status, error };
}

function normalizeSessionExpiry(value) {
  const timestamp = value instanceof Date
    ? value.getTime()
    : typeof value === "string"
      ? Date.parse(value)
      : Number.NaN;
  return Number.isFinite(timestamp)
    ? new Date(timestamp).toISOString()
    : null;
}

/**
 * Builds the shared gate for future private HTTP routes.
 *
 * The authenticator owns cookie, Origin, CSRF and database-session checks.
 * A route handler is called only after those checks succeed and receives
 * the sanitized user identity plus a validated ISO session-expiry value.
 * The raw session token is never passed to route code.
 *
 * This helper is intentionally not mounted in server.js while the active
 * API and frontend still use the legacy Bearer flow.
 */
export function createCookieSessionRouteGuard({ authenticate, sendJson } = {}) {
  if (typeof authenticate !== "function") {
    throw new TypeError("A cookie-session authenticate function is required");
  }
  if (typeof sendJson !== "function") {
    throw new TypeError("A JSON response function is required");
  }

  return async function guardCookieSessionRoute(request, response, handler) {
    if (typeof handler !== "function") {
      throw new TypeError("A protected route handler is required");
    }

    let result;
    try {
      result = await authenticate(request);
    } catch {
      sendJson(response, 503, {
        ok: false,
        error: "session_authentication_unavailable"
      });
      return { authorized: false, status: 503 };
    }

    if (result?.ok !== true) {
      const failure = safeFailure(result);
      sendJson(response, failure.status, {
        ok: false,
        error: failure.error
      });
      return { authorized: false, status: failure.status };
    }

    const user = result.user;
    if (!user || typeof user.id !== "string" || !user.id.trim() || user.id.length > 128 ||
        typeof user.firstName !== "string" || user.firstName.length > 128 ||
        !(user.username === null || typeof user.username === "string") ||
        (typeof user.username === "string" && user.username.length > 64)) {
      sendJson(response, 503, {
        ok: false,
        error: "session_identity_invalid"
      });
      return { authorized: false, status: 503 };
    }

    const sessionExpiresAt = normalizeSessionExpiry(result.expiresAt);
    if (!sessionExpiresAt) {
      sendJson(response, 503, {
        ok: false,
        error: "session_expiry_invalid"
      });
      return { authorized: false, status: 503 };
    }

    await handler({ request, response, user, sessionExpiresAt });
    return { authorized: true };
  };
}
