import { isAllowedOrigin } from "./csrf-protection.js";

/**
 * Validates the Origin header for the public Eitaa login bootstrap route.
 * This route has no session cookie yet, so it cannot use the normal
 * cookie-session/CSRF authenticator. It must still reject missing,
 * duplicate, malformed, and untrusted origins before reading initData.
 */
export function evaluateEitaaBootstrapOrigin(request, allowedOrigins) {
  if (!request || typeof request !== "object" ||
      !request.headers || typeof request.headers !== "object" ||
      !Array.isArray(request.rawHeaders) ||
      request.rawHeaders.length % 2 !== 0 ||
      request.rawHeaders.some((value) => typeof value !== "string")) {
    return { allowed: false, status: 400, error: "origin_header_invalid" };
  }

  let originCount = 0;
  for (let index = 0; index < request.rawHeaders.length; index += 2) {
    if (request.rawHeaders[index].toLowerCase() === "origin") originCount += 1;
  }

  if (originCount !== 1 || typeof request.headers.origin !== "string") {
    return { allowed: false, status: 400, error: "origin_header_invalid" };
  }
  if (!isAllowedOrigin(request.headers.origin, allowedOrigins)) {
    return { allowed: false, status: 403, error: "origin_not_allowed" };
  }

  return { allowed: true };
}
