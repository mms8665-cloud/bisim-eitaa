import test from "node:test";
import assert from "node:assert/strict";
import {
  enqueueGroupAudioQueueRequest, offerNextGroupAudioQueueRequest,
  acceptGroupAudioQueueOffer, cancelGroupAudioQueueRequest,
  GroupAudioQueueError, GROUP_AUDIO_QUEUE_OFFER_SECONDS
} from "./group-audio-queue-repository.js";

const GROUP = "123e4567-e89b-42d3-a456-426614174000";
const REQUEST = "223e4567-e89b-42d3-a456-426614174000";
const USER = { id: "member-1" };

function poolFor(handler) {
  const calls = [];
  const client = {
    async query(sql, values = []) {
      const normalized = sql.replace(/\s+/g, " ").trim();
      calls.push({ sql: normalized, values });
      return handler(normalized, values);
    },
    release() { calls.push({ sql: "RELEASE", values: [] }); }
  };
  return { calls, connect: async () => client, query: async (sql, values = []) => handler(sql.replace(/\s+/g, " ").trim(), values) };
}

const activeGroup = (sql) => sql.startsWith("SELECT id, status FROM groups")
  ? { rows: [{ id: GROUP, status: "active" }] }
  : sql.startsWith("SELECT status FROM group_memberships")
    ? { rows: [{ status: "active" }] }
    : { rows: [], rowCount: 0 };

test("enqueue is authenticated, FIFO-backed and returns an existing active request idempotently", async () => {
  let existing = false;
  const pool = poolFor((sql, values) => {
    const base = activeGroup(sql);
    if (base.rows.length) return base;
    if (sql.startsWith("SELECT request_id, queue_position")) {
      return existing ? { rows: [{ request_id: REQUEST, queue_position: "7", status: "queued" }] } : { rows: [] };
    }
    if (sql.startsWith("INSERT INTO group_audio_queue_requests")) {
      return { rows: [{ request_id: values[0], queue_position: "8", status: "queued" }] };
    }
    return { rows: [], rowCount: 0 };
  });
  const first = await enqueueGroupAudioQueueRequest(pool, { groupId: GROUP, authenticatedUser: USER });
  assert.equal(first.status, "queued");
  assert.equal(first.replayed, false);
  existing = true;
  const replay = await enqueueGroupAudioQueueRequest(pool, { groupId: GROUP, authenticatedUser: USER });
  assert.equal(replay.request_id, REQUEST);
  assert.equal(replay.replayed, true);
});

test("offer waits until no open turn or pending revocation and offers FIFO head for two seconds", async () => {
  const pool = poolFor((sql, values) => {
    if (sql.startsWith("SELECT id, status FROM groups")) return { rows: [{ id: GROUP, status: "active" }] };
    if (sql.startsWith("UPDATE group_audio_queue_requests") && sql.includes("offer_expires_at = NOW()")) {
      return { rows: [{ request_id: REQUEST, status: "offered", queue_position: "1" }] };
    }
    if (sql.startsWith("UPDATE group_audio_queue_requests")) return { rows: [] };
    if (sql.startsWith("SELECT 1 FROM group_audio_turns")) return { rows: [] };
    if (sql.startsWith("SELECT 1 FROM group_audio_revocation_outbox")) return { rows: [] };
    if (sql.startsWith("SELECT request_id, requester_eitaa_user_id")) return { rows: [] };
    if (sql.startsWith("SELECT request_id FROM group_audio_queue_requests")) return { rows: [{ request_id: REQUEST }] };
    return { rows: [], rowCount: 0 };
  });
  const result = await offerNextGroupAudioQueueRequest(pool, { groupId: GROUP });
  assert.equal(result.status, "offered");
  assert.equal(result.alreadyOffered, false);
  const update = pool.calls.find(call => call.sql.includes("offer_expires_at = NOW()"));
  assert.equal(update.values[1], GROUP_AUDIO_QUEUE_OFFER_SECONDS);
  const expireFloorIndex = pool.calls.findIndex(call =>
    call.sql.startsWith("DELETE FROM group_audio_floors") && call.sql.includes("expires_at <= NOW()"));
  const pendingRevocationIndex = pool.calls.findIndex(call =>
    call.sql.startsWith("SELECT 1 FROM group_audio_revocation_outbox"));
  const nextRequestIndex = pool.calls.findIndex(call =>
    call.sql.startsWith("SELECT request_id FROM group_audio_queue_requests"));
  assert.ok(expireFloorIndex >= 0, "expired floor must be deleted through its revocation trigger");
  assert.ok(expireFloorIndex < pendingRevocationIndex);
  assert.ok(pendingRevocationIndex < nextRequestIndex);
});

test("acceptance requires the offered account and a live two-second offer", async () => {
  const pool = poolFor((sql) => {
    if (sql.startsWith("SELECT id, status FROM groups")) return { rows: [{ id: GROUP, status: "active" }] };
    if (sql.startsWith("SELECT status FROM group_memberships")) return { rows: [{ status: "active" }] };
    if (sql.startsWith("SELECT request_id, requester_eitaa_user_id")) {
      return { rows: [{ request_id: REQUEST, requester_eitaa_user_id: USER.id, status: "offered",
        offer_expires_at: new Date(Date.now() + 1500).toISOString(), queue_position: "1" }] };
    }
    if (sql.startsWith("SELECT 1 FROM group_audio_turns")) return { rows: [] };
    if (sql.startsWith("SELECT 1 FROM group_audio_revocation_outbox")) return { rows: [] };
    if (sql.startsWith("UPDATE group_audio_queue_requests")) return { rows: [{ request_id: REQUEST, status: "accepted" }] };
    return { rows: [], rowCount: 0 };
  });
  const result = await acceptGroupAudioQueueOffer(pool, {
    groupId: GROUP, requestId: REQUEST, authenticatedUser: USER
  });
  assert.equal(result.status, "accepted");
});

test("malformed identifiers fail before database access", async () => {
  let connected = false;
  const pool = { connect: async () => { connected = true; throw Error("unexpected"); } };
  await assert.rejects(enqueueGroupAudioQueueRequest(pool, {
    groupId: "bad", authenticatedUser: USER
  }), error => error instanceof GroupAudioQueueError && error.code === "invalid_group_id");
  await assert.rejects(acceptGroupAudioQueueOffer(pool, {
    groupId: GROUP, requestId: "bad", authenticatedUser: USER
  }), error => error instanceof GroupAudioQueueError && error.code === "invalid_request_id");
  assert.equal(connected, false);
});

test("cancellation is limited to the caller's own queued or offered request", async () => {
  let received;
  const pool = poolFor((sql, values) => {
    received = { sql, values };
    return { rows: [{ request_id: REQUEST, status: "cancelled" }] };
  });
  const result = await cancelGroupAudioQueueRequest(pool, {
    groupId: GROUP, requestId: REQUEST, authenticatedUser: USER
  });
  assert.equal(result.cancelled, true);
  assert.deepEqual(received.values, [REQUEST, GROUP, USER.id]);
  assert.match(received.sql, /status IN \('queued', 'offered'\)/);
});
