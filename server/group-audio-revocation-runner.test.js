import test from "node:test";
import assert from "node:assert/strict";
import { runAudioRevocationWorker } from "./group-audio-revocation-runner.js";

function makeSignal() {
  const listeners = new Set();
  return {
    aborted: false,
    addEventListener(_name, callback) { listeners.add(callback); },
    removeEventListener(_name, callback) { listeners.delete(callback); },
    abort() {
      this.aborted = true;
      for (const callback of [...listeners]) callback();
      listeners.clear();
    }
  };
}

function emptyPool() {
  return {
    async connect() {
      return {
        async query() { return { rows: [] }; },
        release() {}
      };
    }
  };
}

test("worker polls while idle and stops cleanly after AbortSignal", async () => {
  const signal = makeSignal();
  let waits = 0;
  const result = await runAudioRevocationWorker({
    pool: emptyPool(),
    revokeParticipant: async () => ({ confirmed: true }),
    signal,
    pollIntervalMs: 500,
    wait: async (milliseconds, receivedSignal) => {
      waits += 1;
      assert.equal(milliseconds, 500);
      assert.equal(receivedSignal, signal);
      signal.abort();
    }
  });

  assert.equal(waits, 1);
  assert.deepEqual(result, {
    stopped: true, batches: 1, claimed: 0, completed: 0, retried: 0, errors: 0
  });
});

test("worker continues after database errors and reports them without a busy loop", async () => {
  const signal = makeSignal();
  const errors = [];
  let waits = 0;
  const pool = {
    async connect() { throw new Error("database temporarily unavailable"); }
  };
  const result = await runAudioRevocationWorker({
    pool,
    revokeParticipant: async () => ({ confirmed: true }),
    signal,
    onError: error => errors.push(error.message),
    wait: async () => {
      waits += 1;
      signal.abort();
    }
  });

  assert.deepEqual(errors, ["database temporarily unavailable"]);
  assert.equal(waits, 1);
  assert.deepEqual(result, {
    stopped: true, batches: 0, claimed: 0, completed: 0, retried: 0, errors: 1
  });
});

test("worker drains a claimed batch before honoring shutdown", async () => {
  const signal = makeSignal();
  const events = [];
  let claimCount = 0;
  const pool = {
    async connect() {
      return {
        async query() {
          claimCount += 1;
          return claimCount === 1 ? {
            rows: [{
              revocation_id: "revocation-1",
              lease_id: "lease-1",
              group_id: "group-1",
              livekit_room_name: "bisim-turn-123e4567-e89b-42d3-a456-426614174000",
              turn_id: "323e4567-e89b-42d3-a456-426614174000",
              participant_identity: "opaque-1",
              claim_token: "claim-1",
              attempts: 1
            }]
          } : { rows: [] };
        },
        release() {}
      };
    },
    async query() {
      events.push("job-completed");
      return { rowCount: 1 };
    }
  };
  const result = await runAudioRevocationWorker({
    pool,
    revokeParticipant: async () => {
      events.push("remote-revocation-confirmed");
      return { confirmed: true };
    },
    signal,
    wait: async () => signal.abort()
  });

  assert.deepEqual(events, ["remote-revocation-confirmed", "job-completed"]);
  assert.deepEqual(result, {
    stopped: true, batches: 2, claimed: 1, completed: 1, retried: 0, errors: 0
  });
});

test("worker emits periodic aggregate progress without identifiers", async () => {
  const signal = makeSignal();
  const progress = [];
  let clockCalls = 0;
  const result = await runAudioRevocationWorker({
    pool: emptyPool(),
    revokeParticipant: async () => ({ confirmed: true }),
    signal,
    progressIntervalMs: 1_000,
    now: () => (++clockCalls === 1 ? 0 : 1_000),
    onProgress: snapshot => {
      progress.push(snapshot);
      signal.abort();
    },
    wait: async () => assert.fail("progress should be emitted before waiting")
  });

  assert.deepEqual(progress, [{
    batches: 1, claimed: 0, completed: 0, retried: 0, errors: 0,
    lastBatch: { claimed: 0, completed: 0, retried: 0, staleClaims: 0 }
  }]);
  assert.equal(result.stopped, true);
});

test("worker isolates failures in progress observers", async () => {
  const signal = makeSignal();
  const result = await runAudioRevocationWorker({
    pool: emptyPool(),
    revokeParticipant: async () => ({ confirmed: true }),
    signal,
    progressIntervalMs: 1_000,
    now: (() => { let calls = 0; return () => (++calls === 1 ? 0 : 1_000); })(),
    onProgress: () => { throw new Error("monitor unavailable"); },
    wait: async () => signal.abort()
  });

  assert.equal(result.stopped, true);
  assert.equal(result.errors, 0);
});

test("worker validates required dependencies and bounded polling interval", async () => {
  const signal = makeSignal();
  const base = {
    pool: emptyPool(),
    revokeParticipant: async () => ({ confirmed: true }),
    signal
  };
  await assert.rejects(
    runAudioRevocationWorker({ ...base, pollIntervalMs: 100 }),
    /invalid_poll_interval/
  );
  await assert.rejects(
    runAudioRevocationWorker({ ...base, progressIntervalMs: 500 }),
    /invalid_progress_interval/
  );
  await assert.rejects(
    runAudioRevocationWorker({ ...base, revokeParticipant: null }),
    /revocation_adapter_required/
  );
  await assert.rejects(
    runAudioRevocationWorker({ ...base, signal: null }),
    /abort_signal_required/
  );
});
