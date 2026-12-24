import { isAllowedOrigin } from "./csrf-protection.js";

const ALLOWED_METHODS = new Set(["GET", "POST"]);
const ALLOWED_REQUEST_HEADERS = new Set([
  "content-type",
  "authorization",
  "x-csrf-token"
]);
const HEADER_NAME_PATTERN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

function countRawHeaders(rawHeaders, targetName) {
  if (!Array.isArray(rawHeaders) || rawHeaders.length % 2 !== 0 ||
      rawHeaders.some((value) => typeof value !== "string")) {
    return null;
  }
  let count = 0;
  for (let index = 0; index < rawHeaders.length; index += 2) {
    if (rawHeaders[index].toLowerCase() === targetName) count += 1;
  }
  return count;
}

function parseRequestedHeaders(value) {
  if (value === undefined || value === "") return [];
  if (typeof value !== "string" || value.length > 2048) return null;
  const entries = value.split(",");
  const parsed = [];
  const seen = new Set();
  for (const entry of entries) {
    const name = entry.trim().toLowerCase();
    if (!name || !HEADER_NAME_PATTERN.test(name) ||
        !ALLOWED_REQUEST_HEADERS.has(name) || seen.has(name)) {
      return null;
    }
    seen.add(name);
    parsed.push(name);
  }
  return parsed;
}

/**
 * Builds exact-origin credentialed CORS response headers for a future server
 * integration. It does not write headers or handle an HTTP request itself.
 * Only current API methods and explicitly required request headers are allowed.
 */
export function evaluateCredentialedCorsRequest(request, {
  allowedOrigins
} = {}) {
  if (!request || typeof request !== "object" ||
      !request.headers || typeof request.headers !== "object" ||
      typeof request.method !== "string") {
    return { allowed: false, reason: "invalid_request" };
  }

  const originCount = countRawHeaders(request.rawHeaders, "origin");
  if (originCount !== 1 || typeof request.headers.origin !== "string") {
    return { allowed: false, reason: "origin_header_invalid" };
  }
  const origin = request.headers.origin;
  if (!isAllowedOrigin(origin, allowedOrigins)) {
    return { allowed: false, reason: "origin_not_allowed" };
  }

  const preflight = request.method === "OPTIONS";
  if (preflight) {
    const methodCount = countRawHeaders(request.rawHeaders, "access-control-request-method");
    const headersCount = countRawHeaders(request.rawHeaders, "access-control-request-headers");
    if (methodCount !== 1 || headersCount === null || headersCount > 1 ||
        typeof request.headers["access-control-request-method"] !== "string") {
      return { allowed: false, reason: "preflight_headers_invalid" };
    }
    const requestedMethod = request.headers["access-control-request-method"];
    if (!ALLOWED_METHODS.has(requestedMethod)) {
      return { allowed: false, reason: "preflight_method_not_allowed" };
    }
    const requestedHeaders = parseRequestedHeaders(
      headersCount === 1 ? request.headers["access-control-request-headers"] : undefined
    );
    if (requestedHeaders === null) {
      return { allowed: false, reason: "preflight_headers_not_allowed" };
    }
  } else {
    if (!ALLOWED_METHODS.has(request.method)) {
      return { allowed: false, reason: "method_not_allowed" };
    }
    const methodCount = countRawHeaders(request.rawHeaders, "access-control-request-method");
    const headersCount = countRawHeaders(request.rawHeaders, "access-control-request-headers");
    if (methodCount === null || headersCount === null || methodCount !== 0 || headersCount !== 0) {
      return { allowed: false, reason: "unexpected_preflight_headers" };
    }
  }

  const headers = {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Credentials": "true",
    "Vary": "Origin"
  };
  if (preflight) {
    headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS";
    headers["Access-Control-Allow-Headers"] = "Content-Type, Authorization, X-CSRF-Token";
    headers["Access-Control-Max-Age"] = "600";
    headers.Vary = "Origin, Access-Control-Request-Method, Access-Control-Request-Headers";
  }
  return { allowed: true, preflight, headers };
}
