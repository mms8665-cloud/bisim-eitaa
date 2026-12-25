import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { handleCredentialedCorsRequest } from "./credentialed-cors-http-adapter.js";

const ORIGIN = "https://mms8665-cloud.github.io";
const allowedOrigins = new Set([ORIGIN]);

async function startServer(t) {
  const server = http.createServer((request, response) => {
    const decision = handleCredentialedCorsRequest(request, response, {
      allowedOrigins
    });
    if (decision.handled) return;
    response.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    response.end(JSON.stringify({ ok: true, method: request.method }));
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(async () => {
    await new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  });
  return `http://127.0.0.1:${server.address().port}`;
}

test("real Node HTTP request receives exact-origin credentialed CORS headers", async (t) => {
  const baseUrl = await startServer(t);
  const response = await fetch(baseUrl + "/protected", {
    headers: { Origin: ORIGIN }
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("access-control-allow-origin"), ORIGIN);
  assert.equal(response.headers.get("access-control-allow-credentials"), "true");
  assert.equal(response.headers.get("vary"), "Origin");
  assert.deepEqual(await response.json(), { ok: true, method: "GET" });
});

test("real Node HTTP preflight accepts only the configured method and headers", async (t) => {
  const baseUrl = await startServer(t);
  const response = await fetch(baseUrl + "/protected", {
    method: "OPTIONS",
    headers: {
      Origin: ORIGIN,
      "Access-Control-Request-Method": "POST",
      "Access-Control-Request-Headers": "content-type, x-csrf-token"
    }
  });
  assert.equal(response.status, 204);
  assert.equal(response.headers.get("access-control-allow-origin"), ORIGIN);
  assert.equal(response.headers.get("access-control-allow-credentials"), "true");
  assert.equal(
    response.headers.get("access-control-allow-methods"),
    "GET, POST, OPTIONS"
  );
  assert.equal(
    response.headers.get("access-control-allow-headers"),
    "Content-Type, Authorization, X-CSRF-Token"
  );
  assert.equal(
    response.headers.get("vary"),
    "Origin, Access-Control-Request-Method, Access-Control-Request-Headers"
  );
  assert.equal(await response.text(), "");
});

test("real Node HTTP request from an untrusted origin is rejected before routing", async (t) => {
  const baseUrl = await startServer(t);
  const response = await fetch(baseUrl + "/protected", {
    headers: { Origin: "https://evil.example" }
  });
  assert.equal(response.status, 403);
  assert.equal(response.headers.get("access-control-allow-origin"), null);
  assert.deepEqual(await response.json(), {
    ok: false,
    error: "origin_not_allowed"
  });
});
