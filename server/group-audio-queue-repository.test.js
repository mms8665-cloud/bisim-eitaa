import test from "node:test";
import assert from "node:assert/strict";
import {
  enqueueGroupAudioQueueRequest, offerNextGroupAudioQueueRequest,
  getGroupAudioQueueRequestStatus, cancelGroupAudioQueueRequest,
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

const activeGroup = (sql) => sql.startsWith("SELECT id, status")
  ? { rows: [{ id: GROUP, status: "active", expired: false }] }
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
    if (sql.startsWith("SELECT id, status")) return { rows: [{ id: GROUP, status: "active", expired: false }] };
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

test("malformed identifiers fail before database access", async () => {
  let connected = false;
  const pool = { connect: async () => { connected = true; throw Error("unexpected"); } };
  await assert.rejects(enqueueGroupAudioQueueRequest(pool, {
    groupId: "bad", authenticatedUser: USER
  }), error => error instanceof GroupAudioQueueError && error.code === "invalid_group_id");
  await assert.rejects(cancelGroupAudioQueueRequest(pool, {
    groupId: GROUP, requestId: "bad", authenticatedUser: USER
  }), error => error instanceof GroupAudioQueueError && error.code === "invalid_request_id");
  assert.equal(connected, false);
});

test("cancellation is limited to the caller's own queued or offered request", async () => {
  let received;
  const pool = poolFor((sql, values) => {
    if (sql.startsWith("SELECT id, status")) {
      return { rows: [{ id: GROUP, status: "active", expired: false }] };
    }
    if (sql.startsWith("SELECT status FROM group_memberships")) {
      return { rows: [{ status: "active" }] };
    }
    if (sql.startsWith("UPDATE group_audio_queue_requests")) received = { sql, values };
    return { rows: [{ request_id: REQUEST, status: "cancelled" }] };
  });
  const result = await cancelGroupAudioQueueRequest(pool, {
    groupId: GROUP, requestId: REQUEST, authenticatedUser: USER
  });
  assert.equal(result.cancelled, true);
  assert.deepEqual(received.values, [REQUEST, GROUP, USER.id]);
  assert.match(received.sql, /status IN \\('queued', 'offered'\\)/);
});


test("expired groups reject enqueue and queue advancement even when the expiry worker is not running", async () => {
  const expiredPool = poolFor(sql => sql.startsWith("SELECT id, status")
    ? { rows: [{ id: GROUP, status: "active", expired: true }] }
    : { rows: [], rowCount: 0 });
  await assert.rejects(enqueueGroupAudioQueueRequest(expiredPool, {
    groupId: GROUP, authenticatedUser: USER
  }), error => error instanceof GroupAudioQueueError && error.code === "group_expired");
  await assert.rejects(offerNextGroupAudioQueueRequest(expiredPool, {
    groupId: GROUP
  }), error => error instanceof GroupAudioQueueError && error.code === "group_expired");
  assert.equal(expiredPool.calls.some(call => call.sql.startsWith("UPDATE group_audio_queue_requests")), false);
});

test("expired groups reject queue cancellation and hide queue status", async () => {
  const expiredPool = poolFor(sql => {
    if (sql.startsWith("SELECT id, status")) return { rows: [{ id: GROUP, status: "active", expired: true }] };
    return { rows: [], rowCount: 0 };
  });
  await assert.rejects(cancelGroupAudioQueueRequest(expiredPool, {
    groupId: GROUP, requestId: REQUEST, authenticatedUser: USER
  }), error => error instanceof GroupAudioQueueError && error.code === "group_expired");
  const statusPool = {
    connect: async () => ({ query: async () => ({ rows: [] }), release() {} }),
    query: async sql => sql.includes("FROM group_audio_queue_requests q")
      ? { rows: [] }
      : { rows: [{ group_status: "active", group_expired: true, member_status: "active" }] }
  };
  await assert.rejects(getGroupAudioQueueRequestStatus(statusPool, {
    groupId: GROUP, authenticatedUser: USER
  }), error => error instanceof GroupAudioQueueError && error.code === "group_expired");
});
