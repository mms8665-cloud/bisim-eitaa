import test from "node:test";
import assert from "node:assert/strict";
import { createLiveKitRevocationAdapter } from "./livekit-revocation-adapter.js";

function verifiedParticipant(overrides = {}) {
  return {
    permission: { canPublish: false, canPublishData: false, canSubscribe: true },
    isPublisher: false,
    tracks: [],
    ...overrides
  };
}

test("adapter revokes publish permissions, preserves subscription, and reads back server state", async () => {
  const calls = [];
  const roomService = {
    async updateParticipant(room, identity, options) {
      calls.push(["update", room, identity, options]);
    },
    async getParticipant(room, identity) {
      calls.push(["get", room, identity]);
      return verifiedParticipant();
    }
  };
  const revoke = createLiveKitRevocationAdapter({ roomService });
  const result = await revoke({ roomName: "group-uuid", participantIdentity: "opaque-uuid" });

  assert.deepEqual(result, { confirmed: true });
  assert.deepEqual(calls, [
    ["update", "group-uuid", "opaque-uuid", {
      permission: { canPublish: false, canPublishData: false, canSubscribe: true }
    }],
    ["get", "group-uuid", "opaque-uuid"]
  ]);
});

test("adapter refuses confirmation if publish permission remains enabled", async () => {
  const roomService = {
    async updateParticipant() {},
    async getParticipant() {
      return verifiedParticipant({ permission: { canPublish: true, canPublishData: false, canSubscribe: true } });
    }
  };
  const revoke = createLiveKitRevocationAdapter({ roomService });
  await assert.rejects(
    revoke({ roomName: "group-uuid", participantIdentity: "opaque-uuid" }),
    /livekit_revocation_not_verified/
  );
});

test("adapter refuses confirmation if subscription is lost, a publisher or a published track remains", async () => {
  for (const participant of [
    verifiedParticipant({ permission: { canPublish: false, canPublishData: false, canSubscribe: false } }),
    verifiedParticipant({ isPublisher: true }),
    verifiedParticipant({ tracks: [{ sid: "track-1" }] }),
    verifiedParticipant({ permission: { canPublish: false, canSubscribe: true } })
  ]) {
    const roomService = {
      async updateParticipant() {},
      async getParticipant() { return participant; }
    };
    const revoke = createLiveKitRevocationAdapter({ roomService });
    await assert.rejects(
      revoke({ roomName: "group-uuid", participantIdentity: "opaque-uuid" }),
      /livekit_revocation_not_verified/
    );
  }
});

test("adapter propagates LiveKit API failures so the outbox job remains retryable", async () => {
  const roomService = {
    async updateParticipant() { throw Object.assign(new Error("temporary failure"), { code: "unavailable" }); },
    async getParticipant() { throw new Error("must not be called"); }
  };
  const revoke = createLiveKitRevocationAdapter({ roomService });
  await assert.rejects(
    revoke({ roomName: "group-uuid", participantIdentity: "opaque-uuid" }),
    error => error.code === "unavailable"
  );
});

test("adapter validates explicit server configuration and applies request timeout", () => {
  assert.throws(() => createLiveKitRevocationAdapter({}), /livekit_url_required/);
  assert.throws(() => createLiveKitRevocationAdapter({
    host: "ftp://livekit.example",
    apiKey: "key",
    apiSecret: "secret"
  }), /livekit_url_invalid/);
  assert.throws(() => createLiveKitRevocationAdapter({
    host: "https://livekit.example",
    apiKey: "key",
    apiSecret: "secret",
    requestTimeoutSeconds: 0
  }), /livekit_request_timeout_invalid/);

  let factoryArgs;
  const revoke = createLiveKitRevocationAdapter({
    host: "https://livekit.example",
    apiKey: "key",
    apiSecret: "secret",
    requestTimeoutSeconds: 6,
    clientFactory: (...args) => {
      factoryArgs = args;
      return {
        async updateParticipant() {},
        async getParticipant() { return verifiedParticipant(); }
      };
    }
  });
  assert.equal(typeof revoke, "function");
  assert.deepEqual(factoryArgs, [
    "https://livekit.example", "key", "secret", { requestTimeout: 6 }
  ]);
});
