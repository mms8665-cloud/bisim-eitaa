import test from "node:test";
import assert from "node:assert/strict";
import { createGroupAudioQueueApiService } from "./group-audio-queue-api-service.js";
import { GroupAudioQueueError } from "./group-audio-queue-repository.js";

const pool = { connect: async () => ({}) };
const user = { id: "authenticated-eitaa-user" };
const groupId = "11111111-1111-4111-8111-111111111111";
const requestId = "22222222-2222-4222-8222-222222222222";

function setup(overrides = {}) {
  const calls = [];
  let current = {
    request_id: requestId, status: "queued", position: 1,
    offer_expires_at: null
  };
  const service = createGroupAudioQueueApiService({
    pool,
    enqueue: async (_pool, input) => {
      calls.push(["enqueue", input]);
      return { replayed: false };
    },
    offerNext: async (_pool, input) => {
      calls.push(["offer", input]);
      if (overrides.blocked) throw new GroupAudioQueueError(overrides.blocked);
      if (overrides.offer) current = { ...current, status: "offered", position: null, offer_expires_at: "2030-01-01T00:00:02Z" };
      return null;
    },
    getStatus: async (_pool, input) => {
      calls.push(["status", input]);
      return current;
    },
    cancel: async (_pool, input) => {
      calls.push(["cancel", input]);
      current = { ...current, status: "cancelled", position: null, offer_expires_at: null };
      return { cancelled: true };
    },
    ...overrides.dependencies
  });
  return { service, calls };
}

test("enqueue returns only the caller's offered turn state", async () => {
  const { service, calls } = setup({ offer: true });
  const result = await service.enqueue({ groupId, authenticatedUser: user });
  assert.equal(result.yourTurn, true);
  assert.equal(result.status, "offered");
  assert.equal(result.requestId, requestId);
  assert.equal(result.replayed, false);
  assert.ok(calls.some(([name]) => name === "offer"));
});

test("status exposes a blocked reason without failing while a prior turn is active", async () => {
  const { service } = setup({ blocked: "floor_revocation_pending" });
  const result = await service.status({ groupId, authenticatedUser: user });
  assert.equal(result.blockedBy, "floor_revocation_pending");
  assert.equal(result.status, "queued");
  assert.equal(result.yourTurn, false);
});

test("cancel only cancels the caller's own queued or offered request", async () => {
  const { service, calls } = setup();
  const result = await service.cancel({ groupId, authenticatedUser: user });
  assert.equal(result.cancelled, true);
  assert.equal(result.status, "cancelled");
  assert.deepEqual(calls.find(([name]) => name === "cancel")[1], {
    groupId, requestId, authenticatedUser: user
  });
});

test("cancel does not cancel a request already consumed by a turn", async () => {
  const { service, calls } = setup({
    dependencies: {
      getStatus: async () => ({ request_id: requestId, status: "consumed" }),
      cancel: async () => { throw new Error("must not cancel consumed request"); }
    }
  });
  const result = await service.cancel({ groupId, authenticatedUser: user });
  assert.equal(result.cancelled, false);
  assert.equal(calls.some(([name]) => name === "cancel"), false);
});

test("unexpected queue advancement failures are not hidden", async () => {
  const { service } = setup({
    dependencies: {
      offerNext: async () => { throw new Error("database unavailable"); }
    }
  });
  await assert.rejects(service.status({ groupId, authenticatedUser: user }), /database unavailable/);
});

test("inactive or unauthorized members cannot advance another member's offer", async () => {
  let advanced = false;
  const { service } = setup({
    dependencies: {
      getStatus: async () => { throw new GroupAudioQueueError("actor_not_active_member"); },
      offerNext: async () => { advanced = true; }
    }
  });
  await assert.rejects(
    service.status({ groupId, authenticatedUser: user }),
    error => error.code === "actor_not_active_member"
  );
  assert.equal(advanced, false);
});
