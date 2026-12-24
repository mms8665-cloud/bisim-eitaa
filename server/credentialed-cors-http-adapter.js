import { evaluateCredentialedCorsRequest } from "./credentialed-cors-policy.js";

const SECURITY_HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer"
};

function rejectionStatus(reason) {
  if (reason === "origin_not_allowed") return 403;
  if (reason === "method_not_allowed" ||
      reason === "preflight_method_not_allowed") return 405;
  return 400;
}

/**
 * Applies the prepared credentialed-CORS policy to a Node HTTP response.
 *
 * Returns { handled: true } after rejecting a request or completing OPTIONS.
 * For an allowed non-preflight request, it sets CORS headers and returns
 * { handled: false, allowed: true } so the caller can continue routing.
 * This adapter is intentionally not mounted in server.js.
 */
export function handleCredentialedCorsRequest(request, response, {
  allowedOrigins
} = {}) {
  if (!response || typeof response.setHeader !== "function" ||
      typeof response.writeHead !== "function" ||
      typeof response.end !== "function") {
    throw new TypeError("A writable HTTP response is required");
  }

  const decision = evaluateCredentialedCorsRequest(request, { allowedOrigins });
  if (!decision.allowed) {
    response.writeHead(rejectionStatus(decision.reason), SECURITY_HEADERS);
    response.end(JSON.stringify({ ok: false, error: decision.reason }));
    return { handled: true, ...decision };
  }

  for (const [name, value] of Object.entries(decision.headers)) {
    response.setHeader(name, value);
  }

  if (decision.preflight) {
    response.writeHead(204);
    response.end();
    return { handled: true, allowed: true, preflight: true };
  }

  return { handled: false, allowed: true, preflight: false };
}
