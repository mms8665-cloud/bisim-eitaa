import test from "node:test";
import assert from "node:assert/strict";
import { createLiveKitRevocationAdapter } from "./livekit-revocation-adapter.js";

test("adapter removes the exact participant and confirms it is absent", async () => {
  const calls = [];
  const roomService = {
    async removeParticipant(room, identity) {
      calls.push(["remove", room, identity]);
    },
    async listParticipants(room) {
      calls.push(["list", room]);
      return [{ identity: "another-participant" }];
    }
  };
  const revoke = createLiveKitRevocationAdapter({ roomService });
  const result = await revoke({ roomName: "group-uuid", participantIdentity: "opaque-uuid" });

  assert.deepEqual(result, { confirmed: true, disconnected: true });
  assert.deepEqual(calls, [
    ["remove", "group-uuid", "opaque-uuid"],
    ["list", "group-uuid"]
  ]);
});

test("adapter treats an already-absent participant as an idempotent success", async () => {
  const roomService = {
    async removeParticipant() {
      throw Object.assign(new Error("participant does not exist"), { code: "not_found" });
    },
    async listParticipants() { return []; }
  };
  const revoke = createLiveKitRevocationAdapter({ roomService });
  assert.deepEqual(
    await revoke({ roomName: "group-uuid", participantIdentity: "opaque-uuid" }),
    { confirmed: true, disconnected: true }
  );
});

test("adapter refuses confirmation while the exact participant remains connected", async () => {
  const roomService = {
    async removeParticipant() {},
    async listParticipants() {
      return [{ identity: "opaque-uuid" }];
    }
  };
  const revoke = createLiveKitRevocationAdapter({ roomService });
  await assert.rejects(
    revoke({ roomName: "group-uuid", participantIdentity: "opaque-uuid" }),
    error => error.code === "livekit_revocation_not_verified"
  );
});

test("adapter propagates removal failure if read-back still finds the participant", async () => {
  const roomService = {
    async removeParticipant() {
      throw Object.assign(new Error("temporary failure"), { code: "unavailable" });
    },
    async listParticipants() { return [{ identity: "opaque-uuid" }]; }
  };
  const revoke = createLiveKitRevocationAdapter({ roomService });
  await assert.rejects(
    revoke({ roomName: "group-uuid", participantIdentity: "opaque-uuid" }),
    error => error.code === "unavailable"
  );
});

test("adapter refuses confirmation when participant read-back fails", async () => {
  const roomService = {
    async removeParticipant() {},
    async listParticipants() { throw Object.assign(new Error("read failed"), { code: "unavailable" }); }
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
        async removeParticipant() {},
        async listParticipants() { return []; }
      };
    }
  });
  assert.equal(typeof revoke, "function");
  assert.deepEqual(factoryArgs, [
    "https://livekit.example", "key", "secret", { requestTimeout: 6 }
  ]);
});
