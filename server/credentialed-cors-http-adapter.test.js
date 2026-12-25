import test from "node:test";
import assert from "node:assert/strict";
import { handleCredentialedCorsRequest } from "./credentialed-cors-http-adapter.js";

const ORIGIN = "https://mms8665-cloud.github.io";
const allowedOrigins = new Set([ORIGIN]);

function makeRequest(method, extraHeaders = {}) {
  const headers = { origin: ORIGIN, ...extraHeaders };
  const rawHeaders = Object.entries(headers).flatMap(([name, value]) => [name, value]);
  return { method, headers, rawHeaders };
}

function makeResponse() {
  const headers = new Map();
  return {
    headers,
    status: null,
    body: null,
    ended: false,
    setHeader(name, value) { headers.set(name.toLowerCase(), value); },
    writeHead(status, extraHeaders = {}) {
      this.status = status;
      for (const [name, value] of Object.entries(extraHeaders)) {
        headers.set(name.toLowerCase(), value);
      }
    },
    end(body = "") { this.body = body; this.ended = true; }
  };
}

test("allowed actual request receives CORS headers and continues routing", () => {
  const response = makeResponse();
  const result = handleCredentialedCorsRequest(
    makeRequest("GET"), response, { allowedOrigins }
  );
  assert.deepEqual(result, { handled: false, allowed: true, preflight: false });
  assert.equal(response.ended, false);
  assert.equal(response.headers.get("access-control-allow-origin"), ORIGIN);
  assert.equal(response.headers.get("access-control-allow-credentials"), "true");
  assert.equal(response.headers.get("vary"), "Origin");
});

test("valid preflight is answered with 204 and cache-safe Vary headers", () => {
  const response = makeResponse();
  const result = handleCredentialedCorsRequest(makeRequest("OPTIONS", {
    "access-control-request-method": "POST",
    "access-control-request-headers": "content-type, x-csrf-token"
  }), response, { allowedOrigins });
  assert.deepEqual(result, { handled: true, allowed: true, preflight: true });
  assert.equal(response.status, 204);
  assert.equal(response.ended, true);
  assert.equal(response.body, "");
  assert.equal(
    response.headers.get("vary"),
    "Origin, Access-Control-Request-Method, Access-Control-Request-Headers"
  );
});

test("untrusted origin is rejected without reflecting an allow-origin header", () => {
  const response = makeResponse();
  const request = makeRequest("GET");
  request.headers.origin = "https://evil.example";
  request.rawHeaders = ["Origin", "https://evil.example"];
  const result = handleCredentialedCorsRequest(request, response, { allowedOrigins });
  assert.equal(result.handled, true);
  assert.equal(response.status, 403);
  assert.equal(response.ended, true);
  assert.equal(response.headers.has("access-control-allow-origin"), false);
  assert.deepEqual(JSON.parse(response.body), {
    ok: false,
    error: "origin_not_allowed"
  });
});

test("unsupported actual method is rejected before route handling", () => {
  const response = makeResponse();
  const result = handleCredentialedCorsRequest(
    makeRequest("DELETE"), response, { allowedOrigins }
  );
  assert.equal(result.handled, true);
  assert.equal(response.status, 405);
  assert.equal(response.ended, true);
});


test("Eitaa login bootstrap POST is allowed through only with the exact configured Origin", () => {
  const response = makeResponse();
  const result = handleCredentialedCorsRequest(
    makeRequest("POST", { "content-type": "application/json" }),
    response,
    { allowedOrigins }
  );
  assert.deepEqual(result, { handled: false, allowed: true, preflight: false });
  assert.equal(response.ended, false);
  assert.equal(response.headers.get("access-control-allow-origin"), ORIGIN);
  assert.equal(response.headers.get("access-control-allow-credentials"), "true");
});

test("Eitaa login bootstrap rejects missing and untrusted Origin before route handling", () => {
  const cases = [
    {
      request: {
        method: "POST",
        headers: { "content-type": "application/json" },
        rawHeaders: ["Content-Type", "application/json"]
      },
      status: 400,
      error: "origin_header_invalid"
    },
    {
      request: makeRequest("POST", {
        origin: "https://evil.example",
        "content-type": "application/json"
      }),
      status: 403,
      error: "origin_not_allowed"
    }
  ];

  for (const { request, status, error } of cases) {
    const response = makeResponse();
    const result = handleCredentialedCorsRequest(request, response, { allowedOrigins });
    assert.equal(result.handled, true);
    assert.equal(response.status, status);
    assert.equal(response.ended, true);
    assert.equal(response.headers.has("access-control-allow-origin"), false);
    assert.deepEqual(JSON.parse(response.body), { ok: false, error });
  }
});

test("invalid response adapter is rejected", () => {
  assert.throws(() => handleCredentialedCorsRequest(
    makeRequest("GET"), {}, { allowedOrigins }
  ), /writable HTTP response/);
});
