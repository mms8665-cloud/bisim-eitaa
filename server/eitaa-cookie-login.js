import { validateEitaaInitData } from "./auth.js";
import { evaluateEitaaBootstrapOrigin } from "./eitaa-bootstrap-origin.js";
import { createSessionInDatabase, revokeSession } from "./sessions-repository.js";
import { buildSessionCookieLoginResult } from "./cookie-session-lifecycle.js";

const SAME_SITE_VALUES = new Set(["Strict", "Lax", "None"]);

/**
 * Prepares a cookie-based Eitaa bootstrap response without writing to HTTP.
 * This helper is deliberately not mounted in server.js until the final API
 * origin and Eitaa WebView cookie behavior are confirmed.
 */
export async function createEitaaCookieLogin({
  request,
  initData,
  pool,
  appToken,
  allowedOrigins,
  csrfSecret,
  sameSite = "None",
  nowMs = Date.now(),
  buildCookieResult = buildSessionCookieLoginResult
} = {}) {
  const origin = evaluateEitaaBootstrapOrigin(request, allowedOrigins);
  if (!origin.allowed) {
    return {
      status: origin.status,
      body: { ok: false, error: origin.error }
    };
  }

  if (typeof csrfSecret !== "string" ||
      Buffer.byteLength(csrfSecret, "utf8") < 32 ||
      !SAME_SITE_VALUES.has(sameSite) ||
      typeof buildCookieResult !== "function") {
    return {
      status: 503,
      body: { ok: false, error: "cookie_auth_not_configured" }
    };
  }

  const authentication = validateEitaaInitData(initData, appToken, nowMs);
  if (!authentication.valid) {
    const status = authentication.error === "auth_not_configured" ? 503 : 401;
    return {
      status,
      body: { ok: false, error: authentication.error }
    };
  }

  if (!pool || typeof pool.connect !== "function") {
    return {
      status: 503,
      body: { ok: false, error: "database_not_configured" }
    };
  }

  let session;
  try {
    session = await createSessionInDatabase(pool, authentication.user);
  } catch {
    return {
      status: 503,
      body: { ok: false, error: "session_creation_failed" }
    };
  }

  try {
    const cookie = buildCookieResult(session, {
      csrfSecret,
      sameSite,
      now: nowMs
    });
    return {
      status: 200,
      setCookie: cookie.setCookie,
      body: {
        ok: true,
        isNewUser: session.isNewUser,
        csrfToken: cookie.csrfToken,
        expiresAt: cookie.expiresAt,
        expiresIn: cookie.expiresIn,
        user: authentication.user,
        startParam: authentication.startParam
      }
    };
  } catch {
    // Do not leave a usable DB session behind when cookie/CSRF construction fails.
    // Revocation is best-effort: a database outage must not expose the session token.
    try {
      await revokeSession(pool, session.token);
    } catch {}
    return {
      status: 503,
      body: { ok: false, error: "cookie_session_creation_failed" }
    };
  }
}
