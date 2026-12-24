const SESSION_COOKIE_NAME = "__Host-bisim_session";
const SESSION_TOKEN_PATTERN = /^[A-Za-z0-9_-]{40,128}$/;
const SAME_SITE_VALUES = new Set(["Strict", "Lax", "None"]);

/**
 * Builds a host-only session cookie. The __Host- prefix requires Secure,
 * Path=/, and no Domain attribute; these properties are deliberately fixed.
 */
export function serializeSessionCookie(token, {
  maxAgeSeconds = 7 * 24 * 60 * 60,
  sameSite = "None"
} = {}) {
  if (typeof token !== "string" || !SESSION_TOKEN_PATTERN.test(token)) {
    throw new TypeError("Invalid session token");
  }
  if (!Number.isSafeInteger(maxAgeSeconds) || maxAgeSeconds < 1 || maxAgeSeconds > 7 * 24 * 60 * 60) {
    throw new TypeError("Invalid session cookie lifetime");
  }
  if (!SAME_SITE_VALUES.has(sameSite)) {
    throw new TypeError("Invalid SameSite policy");
  }
  return `${SESSION_COOKIE_NAME}=${token}; Path=/; Max-Age=${maxAgeSeconds}; HttpOnly; Secure; SameSite=${sameSite}`;
}

/** Clears the host-only session cookie using the same security attributes. */
export function serializeClearedSessionCookie({ sameSite = "None" } = {}) {
  if (!SAME_SITE_VALUES.has(sameSite)) {
    throw new TypeError("Invalid SameSite policy");
  }
  return `${SESSION_COOKIE_NAME}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=${sameSite}`;
}

/**
 * Reads exactly one session cookie. Duplicate cookie names are rejected to
 * avoid ambiguous parsing and cookie-shadowing behavior.
 */
export function readSessionCookie(cookieHeader) {
  if (typeof cookieHeader !== "string" || cookieHeader.length > 8192) return null;
  let found = null;
  for (const part of cookieHeader.split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0) continue;
    const name = part.slice(0, separator).trim();
    if (name !== SESSION_COOKIE_NAME) continue;
    if (found !== null) return null;
    const value = part.slice(separator + 1).trim();
    if (!SESSION_TOKEN_PATTERN.test(value)) return null;
    found = value;
  }
  return found;
}

export const SESSION_COOKIE = SESSION_COOKIE_NAME;
