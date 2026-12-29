import test from "node:test";
import assert from "node:assert/strict";
import { handleGroupAudioQueueHttpRequest } from "./group-audio-queue-http-routes.js";

const groupId = "11111111-1111-4111-8111-111111111111";
const user = { id: "verified-eitaa-account" };

function harness({ method = "POST", suffix = "", userValue = user, service = {} } = {}) {
  const request = { method };
  const response = {};
  const calls = [];
  return {
    calls,
    run: () => handleGroupAudioQueueHttpRequest({
      request, response,
      pathname: `/api/v1/groups/${groupId}/audio/queue${suffix}`,
      queueService: service,
      authenticate: async () => userValue,
      sendJson: (_response, status, payload) => calls.push({ status, payload })
    })
  };
}

test("POST enqueue uses authenticated identity and returns the queue state", async () => {
  let received;
  const h = harness({
    service: { enqueue: async input => { received = input; return { status: "queued", position: 2 }; } }
  });
  assert.equal(await h.run(), true);
  assert.deepEqual(received, { groupId, authenticatedUser: user });
  assert.equal(h.calls[0].status, 200);
  assert.equal(h.calls[0].payload.queue.position, 2);
});

test("GET status polls the authenticated member's own queue state", async () => {
  let received;
  const h = harness({
    method: "GET",
    service: { status: async input => { received = input; return { status: "offered", yourTurn: true }; } }
  });
  await h.run();
  assert.deepEqual(received, { groupId, authenticatedUser: user });
  assert.equal(h.calls[0].payload.queue.yourTurn, true);
});

test("POST cancel cannot supply another account or request identifier", async () => {
  let received;
  const h = harness({
    suffix: "/cancel",
    service: { cancel: async input => { received = input; return { cancelled: true }; } }
  });
  await h.run();
  assert.deepEqual(received, { groupId, authenticatedUser: user });
  assert.equal(h.calls[0].payload.queue.cancelled, true);
});

test("queue routes reject unauthenticated callers", async () => {
  const h = harness({ userValue: null, service: { enqueue: async () => { throw new Error("must not run"); } } });
  await h.run();
  assert.equal(h.calls[0].status, 401);
  assert.equal(h.calls[0].payload.error, "session_invalid_or_expired");
});

test("queue routes reject unsupported methods", async () => {
  const h = harness({ method: "DELETE" });
  await h.run();
  assert.equal(h.calls[0].status, 405);
});

test("queue handler ignores unrelated routes", async () => {
  const h = harness();
  const result = await handleGroupAudioQueueHttpRequest({
    request: { method: "GET" }, response: {},
    pathname: `/api/v1/groups/${groupId}/audio/turns`,
    queueService: {}, authenticate: async () => user,
    sendJson: () => { throw new Error("must not send"); }
  });
  assert.equal(result, false);
});


test("maps expired group queue operations to conflict", async () => {
  for (const [method, suffix, action] of [
    ["POST", "", "enqueue"],
    ["GET", "", "status"],
    ["POST", "/cancel", "cancel"]
  ]) {
    const h = harness({
      method, suffix,
      service: { [action]: async () => { throw Object.assign(new Error("group_expired"), { code: "group_expired" }); } }
    });
    await h.run();
    assert.equal(h.calls[0].status, 409);
    assert.equal(h.calls[0].payload.error, "group_expired");
  }
});
