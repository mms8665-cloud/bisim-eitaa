import test from "node:test";
import assert from "node:assert/strict";
import { evaluateEitaaBootstrapOrigin } from "./eitaa-bootstrap-origin.js";

const ORIGIN = "https://mms8665-cloud.github.io";
const allowedOrigins = new Set([ORIGIN]);

function makeRequest(origin = ORIGIN) {
  return {
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    rawHeaders: ["Origin", origin, "Content-Type", "application/json"]
  };
}

test("allows the exact configured HTTPS Origin for Eitaa login", () => {
  assert.deepEqual(evaluateEitaaBootstrapOrigin(makeRequest(), allowedOrigins), {
    allowed: true
  });
});

test("rejects a missing Origin before login processing", () => {
  const request = {
    method: "POST",
    headers: { "content-type": "application/json" },
    rawHeaders: ["Content-Type", "application/json"]
  };
  assert.deepEqual(evaluateEitaaBootstrapOrigin(request, allowedOrigins), {
    allowed: false, status: 400, error: "origin_header_invalid"
  });
});

test("rejects duplicate Origin headers", () => {
  const request = makeRequest();
  request.rawHeaders.push("Origin", ORIGIN);
  assert.deepEqual(evaluateEitaaBootstrapOrigin(request, allowedOrigins), {
    allowed: false, status: 400, error: "origin_header_invalid"
  });
});

test("rejects untrusted, non-HTTPS, and non-canonical origins", () => {
  for (const origin of [
    "https://evil.example",
    "http://mms8665-cloud.github.io",
    "https://mms8665-cloud.github.io/",
    "null"
  ]) {
    assert.deepEqual(evaluateEitaaBootstrapOrigin(makeRequest(origin), allowedOrigins), {
      allowed: false, status: 403, error: "origin_not_allowed"
    });
  }
});

test("rejects malformed raw header metadata", () => {
  const request = makeRequest();
  request.rawHeaders = ["Origin"];
  assert.deepEqual(evaluateEitaaBootstrapOrigin(request, allowedOrigins), {
    allowed: false, status: 400, error: "origin_header_invalid"
  });
});
