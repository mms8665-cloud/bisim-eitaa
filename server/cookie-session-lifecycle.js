import { createCsrfToken } from "./csrf-protection.js";
import {
  serializeClearedSessionCookie,
  serializeSessionCookie
} from "./session-cookie.js";

const MAX_SESSION_COOKIE_AGE_SECONDS = 7 * 24 * 60 * 60;

function parseExpiry(expiresAt) {
  const value = expiresAt instanceof Date
    ? expiresAt.getTime()
    : typeof expiresAt === "string"
      ? Date.parse(expiresAt)
      : Number.NaN;
  if (!Number.isFinite(value)) {
    throw new TypeError("Invalid database session expiry");
  }
  return value;
}

/**
 * Builds the cookie and browser-visible CSRF value for a newly-created DB
 * session. Cookie Max-Age is bounded by the remaining DB lifetime; it never
 * resets or extends the database session. The session token is not returned.
 */
export function buildSessionCookieLoginResult(session, {
  csrfSecret,
  sameSite = "None",
  now = Date.now()
} = {}) {
  if (!session || typeof session !== "object") {
    throw new TypeError("A database session is required");
  }
  if (!Number.isFinite(now)) {
    throw new TypeError("Invalid current time");
  }

  const expiryMs = parseExpiry(session.expiresAt);
  const remainingSeconds = Math.floor((expiryMs - now) / 1000);
  if (remainingSeconds < 1) {
    throw new Error("session_expired");
  }

  const maxAgeSeconds = Math.min(
    remainingSeconds,
    MAX_SESSION_COOKIE_AGE_SECONDS
  );
  const setCookie = serializeSessionCookie(session.token, {
    maxAgeSeconds,
    sameSite
  });
  const csrfToken = createCsrfToken(session.token, csrfSecret);

  return {
    setCookie,
    csrfToken,
    expiresAt: new Date(expiryMs).toISOString(),
    expiresIn: maxAgeSeconds
  };
}

/** Returns the matching secure deletion cookie for a logout response. */
export function buildSessionCookieLogoutHeader({ sameSite = "None" } = {}) {
  return serializeClearedSessionCookie({ sameSite });
}
