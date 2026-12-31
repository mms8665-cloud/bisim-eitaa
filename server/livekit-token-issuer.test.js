import test from "node:test";
import assert from "node:assert/strict";
import { createLiveKitTokenIssuer, LiveKitTokenIssuerError } from "./livekit-token-issuer.js";

const GROUP_ID = "11111111-1111-4111-8111-111111111111";
const TURN_ID = "22222222-2222-4222-8222-222222222222";
const USER_ID = "987654321";
const IDENTITY = "bisim-33333333-3333-4333-8333-333333333333";
const ROOM = "bisim-turn-44444444-4444-4444-8444-444444444444";
const FIXED_NOW = Date.now();

function participantRow(role = "speaker", overrides = {}) {
  return {
    participant_identity: IDENTITY,
    role,
    room_name: ROOM,
    turn_id: TURN_ID,
    floor_expires_at: new Date(FIXED_NOW + 12_000).toISOString(),
    turn_expires_at: new Date(FIXED_NOW + 25_000).toISOString(),
    ...overrides
  };
}

function createPool(row, { selectError = null } = {}) {
  const calls = [];
  let released = false;
  const client = {
    async query(sql, values) {
      calls.push({ sql, values });
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes("FROM group_audio_turn_participants AS p")) {
        if (selectError) throw selectError;
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
      }
      throw new Error("unexpected_query");
    },
    release() { released = true; }
  };
  return {
    calls,
    get released() { return released; },
    async connect() { return client; }
  };
}

function decodeClaims(token) {
  const parts = token.split(".");
  assert.equal(parts.length, 3);
  return JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
}

function issuerOptions(extra = {}) {
  return {
    apiKey: "test-api-key",
    apiSecret: "test-api-secret-not-returned",
    now: () => FIXED_NOW,
    ...extra
  };
}

test("speaker token is room-bound, microphone-only and no longer than its floor lease", async () => {
  const pool = createPool(participantRow("speaker"));
  const issue = createLiveKitTokenIssuer(issuerOptions());
  const result = await issue(pool, {
    groupId: GROUP_ID,
    turnId: TURN_ID,
    authenticatedUser: { id: USER_ID }
  });

  const claims = decodeClaims(result.token);
  assert.equal(claims.sub, IDENTITY);
  assert.equal(claims.video.room, ROOM);
  assert.equal(claims.video.roomJoin, true);
  assert.equal(claims.video.canPublish, true);
  assert.equal(claims.video.canSubscribe, true);
  assert.equal(claims.video.canPublishData, false);
  assert.deepEqual(claims.video.canPublishSources, ["microphone"]);
  assert.equal(claims.video.roomAdmin, false);
  assert.equal(claims.video.roomCreate, false);
  assert.equal(claims.video.roomList, false);
  assert.equal(result.role, "speaker");
  assert.equal(result.tokenTtlSeconds, 11);
  assert.equal(result.tokenExpiresAt, new Date(FIXED_NOW + 11_000).toISOString());
  assert.equal(Object.hasOwn(result, "apiSecret"), false);
  assert.ok(pool.calls.some((call) => call.sql === "COMMIT"));
  assert.equal(pool.calls.some((call) => call.sql === "ROLLBACK"), false);
  assert.equal(pool.released, true);
});

test("speaker token is also capped by the absolute 25-second turn deadline", async () => {
  const pool = createPool(participantRow("speaker", {
    floor_expires_at: new Date(FIXED_NOW + 60_000).toISOString(),
    turn_expires_at: new Date(FIXED_NOW + 8_000).toISOString()
  }));
  const issue = createLiveKitTokenIssuer(issuerOptions());
  const result = await issue(pool, {
    groupId: GROUP_ID,
    turnId: TURN_ID,
    authenticatedUser: { id: USER_ID }
  });

  assert.equal(result.tokenTtlSeconds, 7);
  assert.equal(decodeClaims(result.token).video.canPublish, true);
});

test("listener token explicitly denies audio, video and data publishing", async () => {
  const pool = createPool(participantRow("listener"));
  const issue = createLiveKitTokenIssuer(issuerOptions());
  const result = await issue(pool, {
    groupId: GROUP_ID,
    turnId: TURN_ID,
    authenticatedUser: { id: USER_ID }
  });

  const claims = decodeClaims(result.token);
  assert.equal(claims.sub, IDENTITY);
  assert.equal(claims.video.room, ROOM);
  assert.equal(claims.video.roomJoin, true);
  assert.equal(claims.video.canPublish, false);
  assert.equal(claims.video.canSubscribe, true);
  assert.equal(claims.video.canPublishData, false);
  assert.equal(Object.hasOwn(claims.video, "canPublishSources"), false);
  assert.equal(result.role, "listener");
  assert.equal(result.tokenTtlSeconds, 11, "listener token must not outlive the 12-second floor lease");
});

test("authorization query locks exact live records and checks durable revocation", async () => {
  const pool = createPool(participantRow("speaker"));
  const issue = createLiveKitTokenIssuer(issuerOptions());
  await issue(pool, {
    groupId: GROUP_ID,
    turnId: TURN_ID,
    authenticatedUser: { id: USER_ID }
  });

  const select = pool.calls.find((call) => call.sql.includes("FROM group_audio_turn_participants AS p"));
  assert.ok(select);
  assert.match(select.sql, /p\.member_eitaa_user_id = \$3/);
  assert.match(select.sql, /p\.state = 'active'/);
  assert.match(select.sql, /t\.state = 'active'/);
  assert.match(select.sql, /g\.status = 'active'/);
  assert.match(select.sql, /g\.expires_at > NOW\(\)/);
  assert.match(select.sql, /m\.status = 'active'/);
  assert.match(select.sql, /pending\.state <> 'completed'/);
  assert.match(select.sql, /FOR UPDATE OF g, m, t, f, p/);
  assert.deepEqual(select.values, [TURN_ID, GROUP_ID, USER_ID, 25]);
});

test("missing participant authorization fails closed and rolls back", async () => {
  const pool = createPool(null);
  const issue = createLiveKitTokenIssuer(issuerOptions());
  await assert.rejects(
    issue(pool, { groupId: GROUP_ID, turnId: TURN_ID, authenticatedUser: { id: USER_ID } }),
    (error) => error instanceof LiveKitTokenIssuerError &&
      error.code === "audio_participant_not_authorized"
  );
  assert.ok(pool.calls.some((call) => call.sql === "ROLLBACK"));
  assert.equal(pool.calls.some((call) => call.sql === "COMMIT"), false);
});

test("malformed backend identity or room binding fails closed", async () => {
  for (const overrides of [
    { participant_identity: USER_ID },
    { room_name: "group-" + ROOM }
  ]) {
    const pool = createPool(participantRow("listener", overrides));
    const issue = createLiveKitTokenIssuer(issuerOptions());
    await assert.rejects(
      issue(pool, { groupId: GROUP_ID, turnId: TURN_ID, authenticatedUser: { id: USER_ID } }),
      (error) => error instanceof LiveKitTokenIssuerError &&
        error.code === "audio_participant_binding_invalid"
    );
    assert.ok(pool.calls.some((call) => call.sql === "ROLLBACK"));
  }
});

test("expired token window fails closed", async () => {
  const pool = createPool(participantRow("speaker", {
    floor_expires_at: new Date(FIXED_NOW + 500).toISOString()
  }));
  const issue = createLiveKitTokenIssuer(issuerOptions());
  await assert.rejects(
    issue(pool, { groupId: GROUP_ID, turnId: TURN_ID, authenticatedUser: { id: USER_ID } }),
    (error) => error instanceof LiveKitTokenIssuerError &&
      error.code === "audio_token_window_expired"
  );
  assert.ok(pool.calls.some((call) => call.sql === "ROLLBACK"));
});

test("token signing failure rolls back the authorization transaction", async () => {
  const pool = createPool(participantRow("listener"));
  const issue = createLiveKitTokenIssuer(issuerOptions({
    accessTokenFactory: () => ({
      addGrant() {},
      async toJwt() { throw new Error("signing_failed"); }
    })
  }));
  await assert.rejects(
    issue(pool, { groupId: GROUP_ID, turnId: TURN_ID, authenticatedUser: { id: USER_ID } }),
    /signing_failed/
  );
  assert.ok(pool.calls.some((call) => call.sql === "ROLLBACK"));
  assert.equal(pool.calls.some((call) => call.sql === "COMMIT"), false);
});

test("issuer rejects missing credentials and malformed request identities", async () => {
  assert.throws(
    () => createLiveKitTokenIssuer({ apiKey: "key", apiSecret: "" }),
    (error) => error instanceof LiveKitTokenIssuerError &&
      error.code === "livekit_credentials_missing"
  );

  const pool = createPool(participantRow("listener"));
  const issue = createLiveKitTokenIssuer(issuerOptions());
  await assert.rejects(
    issue(pool, { groupId: "bad", turnId: TURN_ID, authenticatedUser: { id: USER_ID } }),
    (error) => error instanceof LiveKitTokenIssuerError && error.code === "invalid_group_id"
  );
  assert.equal(pool.calls.length, 0);
});
