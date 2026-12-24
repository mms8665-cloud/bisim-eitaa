import test from "node:test";
import assert from "node:assert/strict";
import { evaluateCredentialedCorsRequest } from "./credentialed-cors-policy.js";

const origin = "https://mms8665-cloud.github.io";
const allowedOrigins = new Set([origin]);

function makeRequest(method, extraHeaders = {}) {
  const headers = { origin, ...extraHeaders };
  const rawHeaders = Object.entries(headers).flatMap(([name, value]) => [name, value]);
  return { method, headers, rawHeaders };
}

test("actual allowed-origin GET receives exact credentialed CORS headers", () => {
  const result = evaluateCredentialedCorsRequest(makeRequest("GET"), { allowedOrigins });
  assert.equal(result.allowed, true);
  assert.deepEqual(result.headers, {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Credentials": "true",
    "Vary": "Origin"
  });
});

test("valid preflight permits only explicit methods and headers", () => {
  const request = makeRequest("OPTIONS", {
    "access-control-request-method": "POST",
    "access-control-request-headers": "content-type, x-csrf-token"
  });
  const result = evaluateCredentialedCorsRequest(request, { allowedOrigins });
  assert.equal(result.allowed, true);
  assert.equal(result.preflight, true);
  assert.equal(result.headers["Access-Control-Allow-Origin"], origin);
  assert.equal(result.headers["Access-Control-Allow-Credentials"], "true");
  assert.equal(result.headers["Access-Control-Allow-Methods"], "GET, POST, OPTIONS");
  assert.equal(result.headers["Access-Control-Max-Age"], "600");
});

test("wildcard, untrusted, missing, and duplicate origins are rejected", () => {
  assert.equal(evaluateCredentialedCorsRequest(
    makeRequest("GET", { origin: "https://evil.example" }), { allowedOrigins }
  ).reason, "origin_not_allowed");
  assert.equal(evaluateCredentialedCorsRequest(
    makeRequest("GET", { origin: "*" }), { allowedOrigins }
  ).reason, "origin_not_allowed");
  const missing = { method: "GET", headers: {}, rawHeaders: [] };
  assert.equal(evaluateCredentialedCorsRequest(missing, { allowedOrigins }).reason, "origin_header_invalid");
  const duplicate = makeRequest("GET");
  duplicate.rawHeaders.push("Origin", origin);
  assert.equal(evaluateCredentialedCorsRequest(duplicate, { allowedOrigins }).reason, "origin_header_invalid");
});

test("preflight rejects unapproved methods and request headers", () => {
  assert.equal(evaluateCredentialedCorsRequest(
    makeRequest("OPTIONS", { "access-control-request-method": "DELETE" }), { allowedOrigins }
  ).reason, "preflight_method_not_allowed");
  assert.equal(evaluateCredentialedCorsRequest(
    makeRequest("OPTIONS", {
      "access-control-request-method": "POST",
      "access-control-request-headers": "content-type, x-evil-header"
    }), { allowedOrigins }
  ).reason, "preflight_headers_not_allowed");
  assert.equal(evaluateCredentialedCorsRequest(
    makeRequest("OPTIONS", {
      "access-control-request-method": "POST",
      "access-control-request-headers": "content-type, CONTENT-TYPE"
    }), { allowedOrigins }
  ).reason, "preflight_headers_not_allowed");
});

test("malformed and duplicate preflight headers fail closed", () => {
  const missing = makeRequest("OPTIONS");
  assert.equal(evaluateCredentialedCorsRequest(missing, { allowedOrigins }).reason, "preflight_headers_invalid");
  const duplicate = makeRequest("OPTIONS", { "access-control-request-method": "POST" });
  duplicate.rawHeaders.push("Access-Control-Request-Method", "GET");
  assert.equal(evaluateCredentialedCorsRequest(duplicate, { allowedOrigins }).reason, "preflight_headers_invalid");
});

test("unsupported actual methods and unexpected preflight headers are rejected", () => {
  assert.equal(evaluateCredentialedCorsRequest(makeRequest("DELETE"), { allowedOrigins }).reason, "method_not_allowed");
  assert.equal(evaluateCredentialedCorsRequest(
    makeRequest("GET", { "access-control-request-method": "POST" }), { allowedOrigins }
  ).reason, "unexpected_preflight_headers");
});
