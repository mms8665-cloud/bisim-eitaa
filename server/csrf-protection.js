import crypto from "node:crypto";

const SESSION_TOKEN_PATTERN = /^[A-Za-z0-9_-]{40,128}$/;
const CSRF_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const CSRF_CONTEXT = "bisim-eitaa:csrf:v1:";

function assertSessionToken(token) {
  if (typeof token !== "string" || !SESSION_TOKEN_PATTERN.test(token)) {
    throw new TypeError("Invalid session token");
  }
}

function assertCsrfSecret(secret) {
  if (typeof secret !== "string" || Buffer.byteLength(secret, "utf8") < 32) {
    throw new TypeError("CSRF secret must contain at least 32 bytes");
  }
}

function isCanonicalHttpsOrigin(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > 2048) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" &&
      url.origin === value &&
      url.username === "" &&
      url.password === "" &&
      url.pathname === "/" &&
      url.search === "" &&
      url.hash === "";
  } catch {
    return false;
  }
}

/**
 * Creates a deterministic, session-bound CSRF value for the authenticated
 * browser to keep in memory and send in X-CSRF-Token.
 * The HMAC key must be a server-only secret, never the session token itself.
 */
export function createCsrfToken(sessionToken, secret) {
  assertSessionToken(sessionToken);
  assertCsrfSecret(secret);
  return crypto.createHmac("sha256", secret)
    .update(CSRF_CONTEXT, "utf8")
    .update(sessionToken, "utf8")
    .digest("base64url");
}

/** Verifies the session-bound CSRF value using a constant-time comparison. */
export function verifyCsrfToken(sessionToken, candidate, secret) {
  assertSessionToken(sessionToken);
  assertCsrfSecret(secret);
  if (typeof candidate !== "string" || !CSRF_TOKEN_PATTERN.test(candidate)) return false;

  const expected = createCsrfToken(sessionToken, secret);
  const expectedBytes = Buffer.from(expected, "ascii");
  const candidateBytes = Buffer.from(candidate, "ascii");
  return expectedBytes.length === candidateBytes.length &&
    crypto.timingSafeEqual(expectedBytes, candidateBytes);
}

/**
 * Requires a canonical HTTPS Origin and an exact allowlist match.
 * Missing, opaque ("null"), malformed, and non-HTTPS origins fail closed.
 */
export function isAllowedOrigin(origin, allowedOrigins) {
  if (!isCanonicalHttpsOrigin(origin)) return false;
  if (!(allowedOrigins instanceof Set) && !Array.isArray(allowedOrigins)) return false;
  return allowedOrigins.some
    ? allowedOrigins.some((allowed) => allowed === origin && isCanonicalHttpsOrigin(allowed))
    : allowedOrigins.has(origin) && isCanonicalHttpsOrigin(origin);
}

export const CSRF_HEADER = "x-csrf-token";
