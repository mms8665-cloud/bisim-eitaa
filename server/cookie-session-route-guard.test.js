import test from "node:test";
import assert from "node:assert/strict";
import { createCookieSessionRouteGuard } from "./cookie-session-route-guard.js";

function responseRecorder() {
  return {
    calls: [],
    sendJson(response, status, body) {
      this.calls.push({ response, status, body });
    }
  };
}

test("factory requires an authenticator and JSON response function", () => {
  assert.throws(() => createCookieSessionRouteGuard(), /authenticate function/);
  assert.throws(() => createCookieSessionRouteGuard({
    authenticate: async () => ({ ok: true })
  }), /JSON response function/);
});

test("authorized route receives sanitized identity but no session token", async () => {
  const recorder = responseRecorder();
  const response = {};
  const request = { method: "GET" };
  let handlerArguments;
  const authenticate = async (received) => {
    assert.equal(received, request);
    return {
      ok: true,
      user: { id: "eitaa-user-123", firstName: "Test", username: null },
      expiresAt: new Date("2030-01-01T00:00:00.000Z"),
      requiresCsrf: false,
      sessionToken: "must-not-reach-route"
    };
  };
  const guard = createCookieSessionRouteGuard({
    authenticate,
    sendJson: recorder.sendJson.bind(recorder)
  });

  const result = await guard(request, response, async (context) => {
    handlerArguments = context;
  });

  assert.deepEqual(result, { authorized: true });
  assert.equal(handlerArguments.request, request);
  assert.equal(handlerArguments.response, response);
  assert.deepEqual(handlerArguments.user, {
    id: "eitaa-user-123",
    firstName: "Test",
    username: null
  });
  assert.equal("sessionToken" in handlerArguments, false);
  assert.equal("expiresAt" in handlerArguments, false);
  assert.equal(handlerArguments.sessionExpiresAt, "2030-01-01T00:00:00.000Z");
  assert.equal(recorder.calls.length, 0);
});

test("unauthenticated requests are rejected before the route handler", async () => {
  const recorder = responseRecorder();
  const guard = createCookieSessionRouteGuard({
    authenticate: async () => ({
      ok: false,
      status: 401,
      error: "session_invalid_or_expired"
    }),
    sendJson: recorder.sendJson.bind(recorder)
  });
  let called = false;
  const response = {};
  const result = await guard({}, response, async () => { called = true; });

  assert.deepEqual(result, { authorized: false, status: 401 });
  assert.equal(called, false);
  assert.deepEqual(recorder.calls, [{
    response,
    status: 401,
    body: { ok: false, error: "session_invalid_or_expired" }
  }]);
});

test("CSRF and Origin failures retain their safe status and never call handler", async () => {
  for (const failure of [
    { status: 403, error: "csrf_token_required" },
    { status: 403, error: "origin_not_allowed" },
    { status: 405, error: "method_not_allowed" }
  ]) {
    const recorder = responseRecorder();
    const guard = createCookieSessionRouteGuard({
      authenticate: async () => ({ ok: false, ...failure }),
      sendJson: recorder.sendJson.bind(recorder)
    });
    let called = false;
    const result = await guard({}, {}, async () => { called = true; });
    assert.deepEqual(result, { authorized: false, status: failure.status });
    assert.equal(called, false);
    assert.equal(recorder.calls[0].status, failure.status);
    assert.deepEqual(recorder.calls[0].body, { ok: false, error: failure.error });
  }
});

test("malformed authenticator results fail closed with a safe status", async () => {
  const recorder = responseRecorder();
  const guard = createCookieSessionRouteGuard({
    authenticate: async () => ({
      ok: "yes",
      status: 200,
      error: "unsafe error text",
      user: { id: "attacker", firstName: "Unexpected", username: null }
    }),
    sendJson: recorder.sendJson.bind(recorder)
  });
  let called = false;
  const result = await guard({}, {}, async () => { called = true; });

  assert.deepEqual(result, { authorized: false, status: 401 });
  assert.equal(called, false);
  assert.deepEqual(recorder.calls[0].body, {
    ok: false,
    error: "session_required"
  });
});

test("authentication exceptions fail closed without leaking details", async () => {
  const recorder = responseRecorder();
  const guard = createCookieSessionRouteGuard({
    authenticate: async () => { throw new Error("database password must not escape"); },
    sendJson: recorder.sendJson.bind(recorder)
  });
  let called = false;
  const result = await guard({}, {}, async () => { called = true; });

  assert.deepEqual(result, { authorized: false, status: 503 });
  assert.equal(called, false);
  assert.deepEqual(recorder.calls[0].body, {
    ok: false,
    error: "session_authentication_unavailable"
  });
  assert.equal(JSON.stringify(recorder.calls).includes("database password"), false);
});

test("invalid or oversized identity fields fail closed", async () => {
  const invalidUsers = [
    { id: "", firstName: "Bad", username: null },
    { id: "   ", firstName: "Bad", username: null },
    { id: "x".repeat(129), firstName: "Bad", username: null },
    { id: "u", firstName: "x".repeat(129), username: null },
    { id: "u", firstName: "Valid", username: "x".repeat(65) },
    { id: "u", firstName: "Valid", username: 42 }
  ];

  for (const user of invalidUsers) {
    const recorder = responseRecorder();
    const guard = createCookieSessionRouteGuard({
      authenticate: async () => ({ ok: true, user }),
      sendJson: recorder.sendJson.bind(recorder)
    });
    let called = false;
    const result = await guard({}, {}, async () => { called = true; });

    assert.deepEqual(result, { authorized: false, status: 503 });
    assert.equal(called, false);
    assert.deepEqual(recorder.calls[0].body, {
      ok: false,
      error: "session_identity_invalid"
    });
  }
});

test("invalid session expiry fails closed before route dispatch", async () => {
  for (const expiresAt of [undefined, "not-a-date", new Date(Number.NaN), 123]) {
    const recorder = responseRecorder();
    const guard = createCookieSessionRouteGuard({
      authenticate: async () => ({
        ok: true,
        user: { id: "eitaa-user-123", firstName: "Test", username: null },
        expiresAt
      }),
      sendJson: recorder.sendJson.bind(recorder)
    });
    let called = false;
    const result = await guard({}, {}, async () => { called = true; });
    assert.deepEqual(result, { authorized: false, status: 503 });
    assert.equal(called, false);
    assert.deepEqual(recorder.calls[0].body, {
      ok: false,
      error: "session_expiry_invalid"
    });
  }
});

test("missing protected handler is a programmer error", async () => {
  const guard = createCookieSessionRouteGuard({
    authenticate: async () => ({ ok: true, user: { id: "u", firstName: "User", username: null } }),
    sendJson() {}
  });
  await assert.rejects(() => guard({}, {}, null), /protected route handler/);
});
