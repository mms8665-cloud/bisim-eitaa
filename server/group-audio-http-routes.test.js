import test from "node:test";
import assert from "node:assert/strict";
import { handleGroupAudioHttpRequest } from "./group-audio-http-routes.js";

const groupId = "11111111-1111-4111-8111-111111111111";
const turnId = "22222222-2222-4222-8222-222222222222";
const leaseId = "33333333-3333-4333-8333-333333333333";
const idempotencyKey = "44444444-4444-4444-8444-444444444444";
const queueRequestId = "55555555-5555-4555-8555-555555555555";
const user = { id: "verified-account" };

function harness({ method = "POST", pathname, body = {}, userValue = user, service = {} } = {}) {
  const request = { method };
  const response = {};
  const calls = [];
  const sendJson = (_response, status, payload) => calls.push({ status, payload });
  const readJson = async () => body;
  const authenticate = async () => userValue;
  return {
    request, response, calls,
    run: () => handleGroupAudioHttpRequest({
      request, response, pathname, audioService: service, authenticate, readJson, sendJson
    })
  };
}

test("start route uses only authenticated session identity and returns speaker turn", async () => {
  let received;
  const h = harness({
    pathname: `/api/v1/groups/${groupId}/audio/turns`,
    body: { idempotencyKey, queueRequestId },
    service: { start: async input => { received = input; return { role: "speaker", token: "jwt" }; } }
  });
  assert.equal(await h.run(), true);
  assert.deepEqual(received, { groupId, idempotencyKey, queueRequestId, authenticatedUser: user });
  assert.equal(h.calls[0].status, 201);
  assert.equal(h.calls[0].payload.turn.role, "speaker");
});

test("listener route does not accept a client role or identity", async () => {
  let received;
  const h = harness({
    pathname: `/api/v1/groups/${groupId}/audio/turns/${turnId}/listen`,
    service: { listen: async input => { received = input; return { role: "listener" }; } }
  });
  assert.equal(await h.run(), true);
  assert.deepEqual(received, { groupId, turnId, authenticatedUser: user });
  assert.equal(h.calls[0].payload.participant.role, "listener");
});

test("renew and end bind the session account to the supplied lease", async () => {
  for (const action of ["renew", "end"]) {
    let received;
    const h = harness({
      pathname: `/api/v1/groups/${groupId}/audio/turns/${turnId}/${action}`,
      body: { leaseId },
      service: { [action]: async input => { received = input; return { ended: action === "end" }; } }
    });
    assert.equal(await h.run(), true);
    assert.deepEqual(received, { groupId, turnId, leaseId, authenticatedUser: user });
  }
});

test("rejects extra client-supplied identity, role, or room fields", async () => {
  const h = harness({
    pathname: `/api/v1/groups/${groupId}/audio/turns`,
    body: { idempotencyKey, role: "speaker", participantIdentity: "forged", roomName: "forged" },
    service: { start: async () => { throw new Error("must not be called"); } }
  });
  await h.run();
  assert.equal(h.calls[0].status, 400);
});

test("rejects invalid group and turn identifiers before calling service", async () => {
  for (const pathname of [
    "/api/v1/groups/not-a-uuid/audio/turns",
    `/api/v1/groups/${groupId}/audio/turns/not-a-uuid/listen`
  ]) {
    const h = harness({ pathname, service: { listen: async () => { throw new Error("must not be called"); } } });
    await h.run();
    assert.equal(h.calls[0].status, 400);
  }
});

test("requires a verified session and keeps audio unavailable when not enabled", async () => {
  const unauthenticated = harness({
    pathname: `/api/v1/groups/${groupId}/audio/turns`,
    userValue: null
  });
  await unauthenticated.run();
  assert.equal(unauthenticated.calls[0].status, 401);

  const disabled = harness({
    pathname: `/api/v1/groups/${groupId}/audio/turns`,
    service: null
  });
  await disabled.run();
  assert.equal(disabled.calls[0].status, 503);
  assert.equal(disabled.calls[0].payload.error, "realtime_audio_not_enabled");
});

test("unmatched path is left for the main router and unsupported method is rejected", async () => {
  const unmatched = harness({ pathname: "/api/v1/groups" });
  assert.equal(await unmatched.run(), false);

  const wrongMethod = harness({
    method: "GET",
    pathname: `/api/v1/groups/${groupId}/audio/turns`,
    service: {}
  });
  await wrongMethod.run();
  assert.equal(wrongMethod.calls[0].status, 405);
});

test("maps stale or terminal turn states to conflict and missing turns to not found", async () => {
  const cases = [
    ["turn_not_found", 404],
    ["turn_lease_expired", 409],
    ["turn_not_provisionable", 409],
    ["turn_not_active", 409],
    ["turn_not_activatable", 409],
    ["turn_not_renewable", 409],
    ["turn_floor_not_found", 409],
    ["turn_lease_not_active", 409],
    ["participant_not_active", 409],
    ["speaker_participant_not_active", 409]
  ];
  for (const [code, expectedStatus] of cases) {
    const h = harness({
      pathname: `/api/v1/groups/${groupId}/audio/turns/${turnId}/listen`,
      service: { listen: async () => { throw Object.assign(new Error(code), { code }); } }
    });
    await h.run();
    assert.equal(h.calls[0].status, expectedStatus, code);
    assert.equal(h.calls[0].payload.error, code);
  }
});

test("classifies invalid authenticated identities as forbidden and corrupted participant bindings as unavailable", async () => {
  const cases = [
    ["invalid_authenticated_user", 403],
    ["audio_participant_binding_invalid", 503]
  ];
  for (const [code, expectedStatus] of cases) {
    const h = harness({
      pathname: `/api/v1/groups/${groupId}/audio/turns/${turnId}/listen`,
      service: { listen: async () => { throw Object.assign(new Error(code), { code }); } }
    });
    await h.run();
    assert.equal(h.calls[0].status, expectedStatus, code);
    assert.equal(h.calls[0].payload.error, code);
  }
});

test("returns 200 when a start request replays an existing idempotent turn", async () => {
  const h = harness({
    pathname: `/api/v1/groups/${groupId}/audio/turns`,
    body: { idempotencyKey, queueRequestId },
    service: { start: async () => ({ turnId, replayed: true }) }
  });
  await h.run();
  assert.equal(h.calls[0].status, 200);
  assert.equal(h.calls[0].payload.turn.replayed, true);
});


test("maps expired group audio operations to conflict", async () => {
  const h = harness({
    pathname: `/api/v1/groups/${groupId}/audio/turns/${turnId}/listen`,
    service: { listen: async () => { throw Object.assign(new Error("group_expired"), { code: "group_expired" }); } }
  });
  await h.run();
  assert.equal(h.calls[0].status, 409);
  assert.equal(h.calls[0].payload.error, "group_expired");
});
