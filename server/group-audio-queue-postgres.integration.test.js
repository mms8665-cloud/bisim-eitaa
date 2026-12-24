import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { createDatabasePool } from "./database.js";
import { runMigrations } from "./migrations-runner.js";
import { createGroupAudioTurn, endGroupAudioTurn, GroupAudioTurnError } from "./group-audio-turn-repository.js";
import {
  enqueueGroupAudioQueueRequest,
  offerNextGroupAudioQueueRequest,
  getGroupAudioQueueRequestStatus,
  GroupAudioQueueError
} from "./group-audio-queue-repository.js";

const enabled = Boolean(process.env.DATABASE_URL);
function newUserId() { return String(crypto.randomBytes(6).readUIntBE(0, 6) + 1); }

test("PostgreSQL audio queue preserves FIFO order, two-second offers and account binding", { skip: !enabled }, async () => {
  const pool = await createDatabasePool({ databaseUrl: process.env.DATABASE_URL, sslMode: "disable" });
  const groupId = crypto.randomUUID();
  const ownerId = newUserId(), firstId = newUserId(), secondId = newUserId();
  try {
    await runMigrations(pool);
    await pool.query(
      "INSERT INTO users (eitaa_user_id, first_name) VALUES ($1, 'Owner'), ($2, 'First'), ($3, 'Second')",
      [ownerId, firstId, secondId]
    );
    await pool.query(
      `INSERT INTO groups (id, name, category, visibility, created_by, owner_id, max_members, status)
       VALUES ($1, 'Audio FIFO integration test', 'factory', 'private', $2, $2, 20, 'active')`,
      [groupId, ownerId]
    );
    await pool.query(
      `INSERT INTO group_memberships (group_id, eitaa_user_id, role, status)
       VALUES ($1, $2, 'owner', 'active'), ($1, $3, 'member', 'active'), ($1, $4, 'member', 'active')`,
      [groupId, ownerId, firstId, secondId]
    );

    const first = await enqueueGroupAudioQueueRequest(pool, {
      groupId, authenticatedUser: { id: firstId }
    });
    const second = await enqueueGroupAudioQueueRequest(pool, {
      groupId, authenticatedUser: { id: secondId }
    });
    assert.equal(first.status, "queued");
    assert.equal(second.status, "queued");
    assert.ok(BigInt(first.queue_position) < BigInt(second.queue_position));

    const offer = await offerNextGroupAudioQueueRequest(pool, { groupId });
    assert.equal(offer.request_id, first.request_id);
    assert.equal(offer.requester_eitaa_user_id, firstId);
    assert.equal(offer.status, "offered");
    const duration = await pool.query(
      `SELECT EXTRACT(EPOCH FROM (offer_expires_at - offered_at)) AS seconds
       FROM group_audio_queue_requests WHERE request_id = $1`,
      [first.request_id]
    );
    assert.equal(Number(duration.rows[0].seconds), 2);

    const replay = await offerNextGroupAudioQueueRequest(pool, { groupId });
    assert.equal(replay.request_id, first.request_id);
    assert.equal(replay.alreadyOffered, true);

    const secondStatus = await getGroupAudioQueueRequestStatus(pool, {
      groupId, authenticatedUser: { id: secondId }
    });
    assert.equal(secondStatus.status, "queued");
    assert.equal(secondStatus.position, 2);
    assert.equal(Object.hasOwn(secondStatus, "requester_eitaa_user_id"), false);

    await assert.rejects(createGroupAudioTurn(pool, {
      groupId,
      idempotencyKey: crypto.randomUUID(),
      queueRequestId: first.request_id,
      authenticatedUser: { id: secondId }
    }), error => error instanceof GroupAudioTurnError && error.code === "queue_offer_not_for_actor");

    const started = await createGroupAudioTurn(pool, {
      groupId,
      idempotencyKey: crypto.randomUUID(),
      queueRequestId: first.request_id,
      authenticatedUser: { id: firstId }
    });
    assert.equal(started.state, "creating");
    const consumed = await pool.query(
      "SELECT status, turn_id, accepted_at, offered_at, offer_expires_at FROM group_audio_queue_requests WHERE request_id = $1",
      [first.request_id]
    );
    assert.equal(consumed.rows[0].status, "consumed");
    assert.equal(consumed.rows[0].turn_id, started.turnId);
    assert.ok(consumed.rows[0].accepted_at);
    assert.equal(consumed.rows[0].offered_at, null);
    assert.equal(consumed.rows[0].offer_expires_at, null);

    await assert.rejects(offerNextGroupAudioQueueRequest(pool, { groupId }),
      error => error instanceof GroupAudioQueueError && error.code === "floor_busy");

    const states = await pool.query(
      "SELECT requester_eitaa_user_id, status FROM group_audio_queue_requests WHERE group_id = $1 ORDER BY queue_position",
      [groupId]
    );
    assert.deepEqual(states.rows, [
      { requester_eitaa_user_id: firstId, status: "consumed" },
      { requester_eitaa_user_id: secondId, status: "queued" }
    ]);

    const ended = await endGroupAudioTurn(pool, {
      groupId, turnId: started.turnId, leaseId: started.leaseId,
      authenticatedUser: { id: firstId }
    });
    assert.equal(ended.ended, true);
    const completedRequest = await pool.query(
      "SELECT status FROM group_audio_queue_requests WHERE request_id = $1",
      [first.request_id]
    );
    assert.equal(completedRequest.rows[0].status, "completed");

    await assert.rejects(offerNextGroupAudioQueueRequest(pool, { groupId }),
      error => error instanceof GroupAudioQueueError && error.code === "floor_revocation_pending");

    const revocation = await pool.query(
      `UPDATE group_audio_revocation_outbox
       SET state = 'processing', claimed_at = NOW(), claim_token = gen_random_uuid()
       WHERE group_id = $1
       RETURNING revocation_id, claim_token`,
      [groupId]
    );
    assert.equal(revocation.rowCount, 1);
    const { completeAudioRevocationJob } = await import("./group-audio-revocation-worker.js");
    assert.equal(await completeAudioRevocationJob(pool, {
      revocationId: revocation.rows[0].revocation_id,
      claimToken: revocation.rows[0].claim_token
    }), true);

    const nextOffer = await offerNextGroupAudioQueueRequest(pool, { groupId });
    assert.equal(nextOffer.request_id, second.request_id);
    assert.equal(nextOffer.requester_eitaa_user_id, secondId);
    assert.equal(nextOffer.status, "offered");
  } finally {
    await pool.query("DELETE FROM groups WHERE id = $1", [groupId]).catch(() => {});
    await pool.query("DELETE FROM group_audio_revocation_outbox WHERE group_id = $1", [groupId]).catch(() => {});
    await pool.query("DELETE FROM users WHERE eitaa_user_id = ANY($1::text[])", [[ownerId, firstId, secondId]]).catch(() => {});
    await pool.end();
  }
});
