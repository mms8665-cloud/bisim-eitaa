import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import net from "node:net";
import { fileURLToPath } from "node:url";

const serverDirectory = fileURLToPath(new URL("../", import.meta.url));
const appToken = "test-only-eitaa-app-token";
let child;
let baseUrl;

function createSignedInitData(overrides = {}) {
  const fields = new URLSearchParams({
    auth_date: String(Math.floor(Date.now() / 1000)),
    user: JSON.stringify({ id: 123456, first_name: "Test", username: "test_user" }),
    query_id: "test-query",
    ...overrides
  });
  if (overrides.query_id === null) fields.delete("query_id");
  const pairs = [...fields.entries()]
    .sort(([keyA], [keyB]) => keyA < keyB ? -1 : keyA > keyB ? 1 : 0)
    .map(([key, value]) => `${key}=${value}`);
  const secretKey = crypto.createHmac("sha256", "WebAppData").update(appToken).digest();
  const hash = crypto.createHmac("sha256", secretKey).update(pairs.join("\n")).digest("hex");
  fields.set("hash", hash);
  return fields.toString();
}

async function getFreePort() {
  const probe = net.createServer();
  await new Promise((resolve, reject) => {
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", resolve);
  });
  const { port } = probe.address();
  await new Promise((resolve, reject) => probe.close((error) => error ? reject(error) : resolve()));
  return port;
}

before(async () => {
  const port = await getFreePort();
  baseUrl = `http://127.0.0.1:${port}`;
  const serverEnv = { ...process.env };
  delete serverEnv.DATABASE_URL;
  delete serverEnv.DATABASE_SSL;
  child = spawn(process.execPath, ["server.js"], {
    cwd: serverDirectory,
    env: {
      ...serverEnv,
      PORT: String(port),
      EITAA_APP_TOKEN: appToken,
      ALLOWED_ORIGINS: "https://mms8665-cloud.github.io"
    },
    stdio: "ignore"
  });

  let ready = false;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (child.exitCode !== null) throw new Error("Server exited before becoming ready");
    try {
      const response = await fetch(`${baseUrl}/health`);
      if (response.ok) {
        ready = true;
        break;
      }
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (!ready) {
    child.kill();
    throw new Error("Server did not become ready within 5 seconds");
  }
});

after(() => {
  if (child && child.exitCode === null) child.kill();
});

test("GET /health returns a healthy service response", async () => {
  const response = await fetch(`${baseUrl}/health`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.equal(response.headers.get("referrer-policy"), "no-referrer");
  assert.equal(response.headers.get("x-frame-options"), "DENY");
  assert.equal(response.headers.get("content-security-policy"), "default-src 'none'; frame-ancestors 'none'");
  assert.deepEqual(await response.json(), {
    ok: true,
    service: "bisim-eitaa-server",
    status: "running"
  });
});

test("GET /health/ready reports database not configured without a connection string", async () => {
  const response = await fetch(`${baseUrl}/health/ready`);
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), {
    ok: false,
    status: "not_ready",
    database: "not_configured"
  });
});

test("GET /api/v1/status reports unfinished capabilities honestly", async () => {
  const response = await fetch(`${baseUrl}/api/v1/status`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    ok: true,
    service: "bisim-eitaa",
    apiVersion: 1,
    stage: "group-member-management",
    authentication: "configured",
    database: "not_configured",
    sessions: "waiting_for_database",
    realtimeAudio: "not_implemented"
  });
});

test("Eitaa login rejects missing and untrusted Origin over real HTTP", async () => {
  const missing = await fetch(`${baseUrl}/api/v1/auth/eitaa`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ initData: createSignedInitData() })
  });
  assert.equal(missing.status, 400);
  assert.deepEqual(await missing.json(), { ok: false, error: "origin_header_invalid" });

  const untrusted = await fetch(`${baseUrl}/api/v1/auth/eitaa`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: "https://evil.example"
    },
    body: JSON.stringify({ initData: createSignedInitData() })
  });
  assert.equal(untrusted.status, 403);
  assert.deepEqual(await untrusted.json(), { ok: false, error: "origin_not_allowed" });
});

test("valid signed Eitaa initData is not issued a session until PostgreSQL is configured", async () => {
  const response = await fetch(`${baseUrl}/api/v1/auth/eitaa`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: "https://mms8665-cloud.github.io" },
    body: JSON.stringify({ initData: createSignedInitData() })
  });
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { ok: false, error: "database_not_configured" });
});

test("valid signed Eitaa initData without optional query_id is accepted", async () => {
  const response = await fetch(`${baseUrl}/api/v1/auth/eitaa`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: "https://mms8665-cloud.github.io" },
    body: JSON.stringify({ initData: createSignedInitData({ query_id: null }) })
  });
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { ok: false, error: "database_not_configured" });
});
test("tampered Eitaa initData is rejected", async () => {
  const fields = new URLSearchParams(createSignedInitData());
  fields.set("user", JSON.stringify({ id: 999, first_name: "Forged" }));
  const response = await fetch(`${baseUrl}/api/v1/auth/eitaa`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: "https://mms8665-cloud.github.io" },
    body: JSON.stringify({ initData: fields.toString() })
  });
  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { ok: false, error: "invalid_signature" });
});

test("expired Eitaa initData is rejected", async () => {
  const oldDate = String(Math.floor(Date.now() / 1000) - 7200);
  const response = await fetch(`${baseUrl}/api/v1/auth/eitaa`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: "https://mms8665-cloud.github.io" },
    body: JSON.stringify({ initData: createSignedInitData({ auth_date: oldDate }) })
  });
  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { ok: false, error: "init_data_expired" });
});

test("malformed JSON is rejected by the auth endpoint", async () => {
  const response = await fetch(`${baseUrl}/api/v1/auth/eitaa`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: "https://mms8665-cloud.github.io" },
    body: "{"
  });
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { ok: false, error: "invalid_json" });
});

test("duplicate initData parameters are rejected", async () => {
  const valid = createSignedInitData();
  const response = await fetch(`${baseUrl}/api/v1/auth/eitaa`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: "https://mms8665-cloud.github.io" },
    body: JSON.stringify({ initData: valid + "&user=%7B%22id%22%3A999%7D" })
  });
  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { ok: false, error: "duplicate_parameter" });
});

test("session profile endpoint stays unavailable until the database is configured", async () => {
  const response = await fetch(`${baseUrl}/api/v1/me`, {
    headers: { Authorization: `Bearer ${"A".repeat(43)}` }
  });
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { ok: false, error: "database_not_configured" });
});

test("logout endpoint stays unavailable until the database is configured", async () => {
  const response = await fetch(`${baseUrl}/api/v1/auth/logout`, {
    method: "POST",
    headers: { Authorization: `Bearer ${"A".repeat(43)}` }
  });
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { ok: false, error: "database_not_configured" });
});

test("unknown paths return 404", async () => {
  const response = await fetch(`${baseUrl}/missing`);
  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), { ok: false, error: "not_found" });
});

test("unsupported methods return 405", async () => {
  const response = await fetch(`${baseUrl}/health`, { method: "POST" });
  assert.equal(response.status, 405);
  assert.deepEqual(await response.json(), { ok: false, error: "method_not_allowed" });
});

test("allowed frontend origin receives CORS permission", async () => {
  const response = await fetch(`${baseUrl}/health`, {
    headers: { Origin: "https://mms8665-cloud.github.io" }
  });
  assert.equal(response.headers.get("access-control-allow-origin"), "https://mms8665-cloud.github.io");
});

test("unapproved origin is rejected for preflight", async () => {
  const response = await fetch(`${baseUrl}/health`, {
    method: "OPTIONS",
    headers: {
      Origin: "https://example.invalid",
      "Access-Control-Request-Method": "GET"
    }
  });
  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { ok: false, error: "origin_not_allowed" });
});

test("future-dated Eitaa initData is rejected", async () => {
  const futureDate = String(Math.floor(Date.now() / 1000) + 300);
  const response = await fetch(`${baseUrl}/api/v1/auth/eitaa`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: "https://mms8665-cloud.github.io" },
    body: JSON.stringify({ initData: createSignedInitData({ auth_date: futureDate }) })
  });
  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { ok: false, error: "auth_date_in_future" });
});

test("malformed user JSON is rejected even when the payload is correctly signed", async () => {
  const response = await fetch(`${baseUrl}/api/v1/auth/eitaa`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: "https://mms8665-cloud.github.io" },
    body: JSON.stringify({ initData: createSignedInitData({ user: "{not-json" }) })
  });
  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { ok: false, error: "invalid_user_data" });
});

test("oversized request bodies are rejected", async () => {
  const response = await fetch(`${baseUrl}/api/v1/auth/eitaa`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: "https://mms8665-cloud.github.io" },
    body: JSON.stringify({ initData: "x".repeat(20_000) })
  });
  assert.equal(response.status, 413);
  assert.deepEqual(await response.json(), { ok: false, error: "body_too_large" });
});

test("allowed CORS preflight requests receive the expected methods", async () => {
  const response = await fetch(`${baseUrl}/health`, {
    method: "OPTIONS",
    headers: {
      Origin: "https://mms8665-cloud.github.io",
      "Access-Control-Request-Method": "POST"
    }
  });
  assert.equal(response.status, 204);
  assert.equal(response.headers.get("access-control-allow-origin"), "https://mms8665-cloud.github.io");
  assert.equal(response.headers.get("access-control-allow-methods"), "GET, POST, OPTIONS");
});


test("group creation requires a bearer session and ignores caller-supplied identity", async () => {
  const response = await fetch(`${baseUrl}/api/v1/groups`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      userId: "forged-user",
      authenticatedUser: { id: "forged-user" },
      name: "Test group",
      category: "factory",
      visibility: "private"
    })
  });
  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { ok: false, error: "session_required" });
});

test("group creation does not proceed with a token when PostgreSQL is unavailable", async () => {
  const response = await fetch(`${baseUrl}/api/v1/groups`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${"A".repeat(43)}`
    },
    body: JSON.stringify({
      name: "Test group",
      category: "factory",
      visibility: "private"
    })
  });
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { ok: false, error: "database_not_configured" });
});

test("GET /api/v1/groups is rejected because group creation is POST-only", async () => {
  const response = await fetch(`${baseUrl}/api/v1/groups`);
  assert.equal(response.status, 405);
  assert.deepEqual(await response.json(), { ok: false, error: "method_not_allowed" });
});


test("GET /api/v1/groups/mine requires a bearer session", async () => {
  const response = await fetch(`${baseUrl}/api/v1/groups/mine`);
  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { ok: false, error: "session_required" });
});

test("GET /api/v1/groups/mine stays unavailable until PostgreSQL is configured", async () => {
  const response = await fetch(`${baseUrl}/api/v1/groups/mine`, {
    headers: { Authorization: `Bearer ${"A".repeat(43)}` }
  });
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { ok: false, error: "database_not_configured" });
});

test("POST /api/v1/groups/mine is rejected because the lookup endpoint is read-only", async () => {
  const response = await fetch(`${baseUrl}/api/v1/groups/mine`, { method: "POST" });
  assert.equal(response.status, 405);
  assert.deepEqual(await response.json(), { ok: false, error: "method_not_allowed" });
});


test("group invitation creation requires a bearer session", async () => {
  const response = await fetch(`${baseUrl}/api/v1/groups/123e4567-e89b-42d3-a456-426614174000/invites`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ invitedEitaaUserId: "target-user" })
  });
  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { ok: false, error: "session_required" });
});

test("group invitation creation stays unavailable until PostgreSQL is configured", async () => {
  const response = await fetch(`${baseUrl}/api/v1/groups/123e4567-e89b-42d3-a456-426614174000/invites`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${"A".repeat(43)}`
    },
    body: JSON.stringify({ invitedEitaaUserId: "target-user" })
  });
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { ok: false, error: "database_not_configured" });
});

test("group invitation creation route rejects other HTTP methods", async () => {
  const response = await fetch(`${baseUrl}/api/v1/groups/123e4567-e89b-42d3-a456-426614174000/invites`);
  assert.equal(response.status, 405);
  assert.deepEqual(await response.json(), { ok: false, error: "method_not_allowed" });
});

test("invitation acceptance requires a bearer session", async () => {
  const response = await fetch(`${baseUrl}/api/v1/invites/accept`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token: "A".repeat(43) })
  });
  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { ok: false, error: "session_required" });
});

test("invitation acceptance stays unavailable until PostgreSQL is configured", async () => {
  const response = await fetch(`${baseUrl}/api/v1/invites/accept`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${"A".repeat(43)}`
    },
    body: JSON.stringify({ token: "A".repeat(43) })
  });
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { ok: false, error: "database_not_configured" });
});

test("invitation acceptance route rejects other HTTP methods", async () => {
  const response = await fetch(`${baseUrl}/api/v1/invites/accept`);
  assert.equal(response.status, 405);
  assert.deepEqual(await response.json(), { ok: false, error: "method_not_allowed" });
});


test("membership request creation requires a bearer session", async () => {
  const response = await fetch(`${baseUrl}/api/v1/groups/123e4567-e89b-42d3-a456-426614174000/requests`, {
    method: "POST"
  });
  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { ok: false, error: "session_required" });
});

test("membership request listing requires a bearer session", async () => {
  const response = await fetch(`${baseUrl}/api/v1/groups/123e4567-e89b-42d3-a456-426614174000/requests`);
  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { ok: false, error: "session_required" });
});

test("membership request decisions require a bearer session", async () => {
  const response = await fetch(`${baseUrl}/api/v1/groups/123e4567-e89b-42d3-a456-426614174000/requests/223e4567-e89b-42d3-a456-426614174000/decision`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ decision: "approve" })
  });
  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { ok: false, error: "session_required" });
});

test("membership request endpoints stay unavailable until PostgreSQL is configured", async () => {
  const headers = { Authorization: `Bearer ${"A".repeat(43)}` };
  const creation = await fetch(`${baseUrl}/api/v1/groups/123e4567-e89b-42d3-a456-426614174000/requests`, {
    method: "POST",
    headers
  });
  const listing = await fetch(`${baseUrl}/api/v1/groups/123e4567-e89b-42d3-a456-426614174000/requests`, {
    headers
  });
  const decision = await fetch(`${baseUrl}/api/v1/groups/123e4567-e89b-42d3-a456-426614174000/requests/223e4567-e89b-42d3-a456-426614174000/decision`, {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({ decision: "approve" })
  });

  for (const response of [creation, listing, decision]) {
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { ok: false, error: "database_not_configured" });
  }
});


test("group member roster requires a bearer session", async () => {
  const response = await fetch(`${baseUrl}/api/v1/groups/123e4567-e89b-42d3-a456-426614174000/members`);
  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { ok: false, error: "session_required" });
});

test("group member roster stays unavailable until PostgreSQL is configured", async () => {
  const response = await fetch(`${baseUrl}/api/v1/groups/123e4567-e89b-42d3-a456-426614174000/members`, {
    headers: { Authorization: `Bearer ${"A".repeat(43)}` }
  });
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { ok: false, error: "database_not_configured" });
});

test("group member roster endpoint rejects write methods", async () => {
  const response = await fetch(`${baseUrl}/api/v1/groups/123e4567-e89b-42d3-a456-426614174000/members`, {
    method: "POST"
  });
  assert.equal(response.status, 405);
  assert.deepEqual(await response.json(), { ok: false, error: "method_not_allowed" });
});


test("membership request listing rejects malformed pagination before authentication", async () => {
  for (const path of [
    "/api/v1/groups/123e4567-e89b-42d3-a456-426614174000/requests?offset=-1",
    "/api/v1/groups/123e4567-e89b-42d3-a456-426614174000/requests?offset=1&offset=2",
    "/api/v1/groups/123e4567-e89b-42d3-a456-426614174000/requests?offset=100001"
  ]) {
    const response = await fetch(baseUrl + path);
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), {
      ok: false, error: "invalid_membership_request_pagination"
    });
  }
});

test("removed and banned member list endpoints reject malformed pagination before authentication", async () => {
  for (const path of [
    "/api/v1/groups/123e4567-e89b-42d3-a456-426614174000/removed-members?offset=-1",
    "/api/v1/groups/123e4567-e89b-42d3-a456-426614174000/banned-members?offset=1&offset=2",
    "/api/v1/groups/123e4567-e89b-42d3-a456-426614174000/removed-members?offset=100001"
  ]) {
    const response = await fetch(baseUrl + path);
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { ok: false, error: "invalid_member_list_pagination" });
  }
});

test("public group discovery rejects malformed pagination before checking database readiness", async () => {
  const response = await fetch(`${baseUrl}/api/v1/groups/discover?offset=invalid`);
  assert.equal(response.status, 400);
  const body = await response.json();
  assert.equal(body.error, "invalid_group_search");
});
