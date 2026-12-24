import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const entrypoint = fileURLToPath(new URL("./run-audio-revocation-worker.js", import.meta.url));

function runWorker(environment) {
  return spawnSync(process.execPath, [entrypoint], {
    encoding: "utf8",
    env: { ...process.env, ...environment }
  });
}

test("worker fails closed when required database configuration is missing", () => {
  const result = runWorker({
    DATABASE_URL: "",
    LIVEKIT_URL: "https://livekit.invalid",
    LIVEKIT_API_KEY: "test-key",
    LIVEKIT_API_SECRET: "test-secret"
  });

  assert.equal(result.status, 1);
  assert.match(result.stderr, /audio_revocation_worker_failed code=database_url_required/);
  assert.doesNotMatch(result.stderr, /test-secret|test-key/);
});

test("worker validates bounded polling configuration before opening connections", () => {
  const result = runWorker({
    DATABASE_URL: "postgres://invalid.invalid/test",
    LIVEKIT_URL: "https://livekit.invalid",
    LIVEKIT_API_KEY: "test-key",
    LIVEKIT_API_SECRET: "test-secret",
    AUDIO_REVOCATION_POLL_MS: "100"
  });

  assert.equal(result.status, 1);
  assert.match(result.stderr, /audio_revocation_worker_failed code=audio_revocation_poll_ms_invalid/);
  assert.doesNotMatch(result.stderr, /test-secret|test-key/);
});

test("worker rejects a batch size that exceeds the bounded claim window", () => {
  const result = runWorker({
    DATABASE_URL: "postgres://invalid.invalid/test",
    LIVEKIT_URL: "https://livekit.invalid",
    LIVEKIT_API_KEY: "test-key",
    LIVEKIT_API_SECRET: "test-secret",
    AUDIO_REVOCATION_BATCH_SIZE: "3"
  });

  assert.equal(result.status, 1);
  assert.match(result.stderr, /audio_revocation_worker_failed code=audio_revocation_batch_size_invalid/);
  assert.doesNotMatch(result.stderr, /test-secret|test-key/);
});

test("worker rejects a visibility timeout shorter than the safe default window", () => {
  const result = runWorker({
    DATABASE_URL: "postgres://invalid.invalid/test",
    LIVEKIT_URL: "https://livekit.invalid",
    LIVEKIT_API_KEY: "test-key",
    LIVEKIT_API_SECRET: "test-secret",
    AUDIO_REVOCATION_VISIBILITY_SECONDS: "30"
  });

  assert.equal(result.status, 1);
  assert.match(result.stderr, /audio_revocation_worker_failed code=audio_revocation_visibility_seconds_invalid/);
  assert.doesNotMatch(result.stderr, /test-secret|test-key/);
});
