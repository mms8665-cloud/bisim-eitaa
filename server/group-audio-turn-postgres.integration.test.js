import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { createDatabasePool } from "./database.js";
import { runMigrations } from "./migrations-runner.js";
import { createLiveKitTokenIssuer } from "./livekit-token-issuer.js";
import {
  createGroupAudioTurn, activateGroupAudioTurn, renewGroupAudioTurn, endGroupAudioTurn,
  registerGroupAudioTurnListener, GroupAudioTurnError
} from "./group-audio-turn-repository.js";

const enabled = Boolean(process.env.DATABASE_URL);
function newUserId() { return String(crypto.randomBytes(6).readUIntBE(0, 6) + 1); }

test("PostgreSQL turn repository serializes speakers and preserves revocation before the next turn", { skip: !enabled }, async () => {
  const pool = await createDatabasePool({ databaseUrl: process.env.DATABASE_URL, sslMode: "disable" });
  const groupId = crypto.randomUUID();
  const ownerId = newUserId(), firstId = newUserId(), secondId = newUserId();
  try {
    await runMigrations(pool);
    await pool.query(
      "INSERT INTO users (eitaa_user_id, first_name) VALUES ($1, 'Owner'), ($2, 'Speaker one'), ($3, 'Speaker two')",
      [ownerId, firstId, secondId]
    );
    await pool.query(
      `INSERT INTO groups (id, name, category, visibility, created_by, owner_id, max_members, status)
       VALUES ($1, 'Audio turn repository test', 'factory', 'private', $2, $2, 20, 'active')`,
      [groupId, ownerId]
    );
    await pool.query(
      `INSERT INTO group_memberships (group_id, eitaa_user_id, role, status)
       VALUES ($1, $2, 'owner', 'active'), ($1, $3, 'member', 'active'), ($1, $4, 'member', 'active')`,
      [groupId, ownerId, firstId, secondId]
    );

    const firstRequestKey = crypto.randomUUID();
    const secondRequestKey = crypto.randomUUID();
    const outcomes = await Promise.allSettled([
      createGroupAudioTurn(pool, { groupId, idempotencyKey: firstRequestKey, authenticatedUser: { id: firstId } }),
      createGroupAudioTurn(pool, { groupId, idempotencyKey: secondRequestKey, authenticatedUser: { id: secondId } })
    ]);
    const winners = outcomes.filter(item => item.status === "fulfilled");
    const losers = outcomes.filter(item => item.status === "rejected");
    assert.equal(winners.length, 1, "only one concurrent request may create an open turn");
    assert.equal(losers.length, 1);
    assert.ok(losers[0].reason instanceof GroupAudioTurnError);
    assert.equal(losers[0].reason.code, "floor_busy");

    const created = winners[0].value;
    const holderId = outcomes[0].status === "fulfilled" ? firstId : secondId;
    const winningRequestKey = outcomes[0].status === "fulfilled" ? firstRequestKey : secondRequestKey;
    assert.equal(created.state, "creating");
    assert.match(created.roomName, /^bisim-turn-[0-9a-f-]{36}$/i);
    assert.match(created.participantIdentity, /^bisim-[0-9a-f-]{36}$/i);

    const floorBeforeActivation = await pool.query(
      "SELECT turn_id, lease_id, livekit_room_name, livekit_participant_identity FROM group_audio_floors WHERE group_id = $1",
      [groupId]
    );
    assert.equal(floorBeforeActivation.rowCount, 1);
    assert.equal(floorBeforeActivation.rows[0].turn_id, created.turnId);
    assert.equal(floorBeforeActivation.rows[0].lease_id, created.leaseId);
    assert.equal(floorBeforeActivation.rows[0].livekit_room_name, created.roomName);
    assert.equal(floorBeforeActivation.rows[0].livekit_participant_identity, created.participantIdentity);

    const activated = await activateGroupAudioTurn(pool, {
      groupId, turnId: created.turnId, leaseId: created.leaseId,
      authenticatedUser: { id: holderId }
    });
    assert.equal(activated.state, "active");
    assert.equal(activated.room_name, created.roomName);
    assert.equal(activated.participant_identity, created.participantIdentity);

    const listener = await registerGroupAudioTurnListener(pool, {
      groupId, turnId: created.turnId, authenticatedUser: { id: ownerId }
    });
    assert.equal(listener.role, "listener");
    assert.equal(listener.state, "active");
    assert.match(listener.participant_identity, /^bisim-[0-9a-f-]{36}$/i);
    assert.notEqual(listener.participant_identity, ownerId);
    const listenerReplay = await registerGroupAudioTurnListener(pool, {
      groupId, turnId: created.turnId, authenticatedUser: { id: ownerId }
    });
    assert.equal(listenerReplay.replayed, true);
    assert.equal(listenerReplay.participant_identity, listener.participant_identity);
    assert.equal(listenerReplay.participant_id, listener.participant_id);

    // Keep the live authorization window deterministic for this integration test.
    await pool.query("UPDATE group_audio_turns SET created_at = NOW() WHERE turn_id = $1", [created.turnId]);
    await pool.query(
      "UPDATE group_audio_floors SET expires_at = NOW() + INTERVAL '12 seconds' WHERE turn_id = $1",
      [created.turnId]
    );
    const issueToken = createLiveKitTokenIssuer({
      apiKey: "postgres-integration-test-key",
      apiSecret: "postgres-integration-test-secret"
    });
    const speakerToken = await issueToken(pool, {
      groupId, turnId: created.turnId, authenticatedUser: { id: holderId }
    });
    const speakerClaims = JSON.parse(Buffer.from(
      speakerToken.token.split(".")[1], "base64url"
    ).toString("utf8"));
    assert.equal(speakerClaims.sub, created.participantIdentity);
    assert.equal(speakerClaims.video.room, created.roomName);
    assert.equal(speakerClaims.video.canPublish, true);
    assert.deepEqual(speakerClaims.video.canPublishSources, ["microphone"]);
    assert.equal(speakerClaims.video.canPublishData, false);

    const listenerToken = await issueToken(pool, {
      groupId, turnId: created.turnId, authenticatedUser: { id: ownerId }
    });
    const listenerClaims = JSON.parse(Buffer.from(
      listenerToken.token.split(".")[1], "base64url"
    ).toString("utf8"));
    assert.equal(listenerClaims.video.room, created.roomName);
    assert.equal(listenerClaims.video.canPublish, false);
    assert.equal(listenerClaims.video.canSubscribe, true);
    assert.equal(listenerClaims.video.canPublishData, false);

    const replay = await createGroupAudioTurn(pool, {
      groupId, idempotencyKey: winningRequestKey, authenticatedUser: { id: holderId }
    });
    assert.equal(replay.replayed, true);
    assert.equal(replay.turnId, created.turnId);
    assert.equal(replay.roomName, created.roomName);
    assert.equal(replay.leaseId, created.leaseId);
    assert.equal(replay.state, "active");
    assert.equal(replay.speakerParticipantState, "active");

    await assert.rejects(createGroupAudioTurn(pool, {
      groupId, idempotencyKey: crypto.randomUUID(),
      authenticatedUser: { id: holderId === firstId ? secondId : firstId }
    }), error => error instanceof GroupAudioTurnError && error.code === "floor_busy");
    const ended = await endGroupAudioTurn(pool, {
      groupId, turnId: created.turnId, leaseId: created.leaseId, authenticatedUser: { id: holderId }
    });
    assert.equal(ended.ended, true);

    const turnRow = await pool.query("SELECT state FROM group_audio_turns WHERE turn_id = $1", [created.turnId]);
    assert.equal(turnRow.rows[0].state, "ended");
    const revokeRow = await pool.query(
      "SELECT state, livekit_room_name, participant_identity, turn_id FROM group_audio_revocation_outbox WHERE lease_id = $1",
      [created.leaseId]
    );
    assert.equal(revokeRow.rowCount, 2, "ending a turn must enqueue speaker and listener revocations");
    assert.ok(revokeRow.rows.every(row => row.state === "pending"));
    assert.ok(revokeRow.rows.every(row => row.livekit_room_name === created.roomName));
    assert.ok(revokeRow.rows.every(row => row.turn_id === created.turnId));
    assert.deepEqual(new Set(revokeRow.rows.map(row => row.participant_identity)),
      new Set([created.participantIdentity, listener.participant_identity]));

    await assert.rejects(createGroupAudioTurn(pool, {
      groupId, idempotencyKey: crypto.randomUUID(), authenticatedUser: { id: holderId }
    }), error => error instanceof GroupAudioTurnError && error.code === "floor_revocation_pending");

    const { completeAudioRevocationJob } = await import("./group-audio-revocation-worker.js");
    const turnJobs = await pool.query(
      `UPDATE group_audio_revocation_outbox
       SET state = 'processing', claimed_at = NOW(), claim_token = gen_random_uuid()
       WHERE lease_id = $1
       RETURNING revocation_id, claim_token`,
      [created.leaseId]
    );
    assert.equal(turnJobs.rowCount, 2);
    for (const job of turnJobs.rows) {
      assert.equal(await completeAudioRevocationJob(pool, {
        revocationId: job.revocation_id, claimToken: job.claim_token
      }), true);
    }
    const participants = await pool.query(
      "SELECT state FROM group_audio_turn_participants WHERE turn_id = $1", [created.turnId]
    );
    assert.equal(participants.rowCount, 2);
    assert.ok(participants.rows.every(row => row.state === "revoked"));
    const next = await createGroupAudioTurn(pool, { groupId, idempotencyKey: crypto.randomUUID(), authenticatedUser: { id: holderId } });
    assert.notEqual(next.roomName, created.roomName, "a later turn must never reuse the previous room name");
    assert.notEqual(next.turnId, created.turnId);
    await activateGroupAudioTurn(pool, {
      groupId, turnId: next.turnId, leaseId: next.leaseId,
      authenticatedUser: { id: holderId }
    });
    const listenerMemberId = holderId === firstId ? secondId : firstId;
    const nextListener = await registerGroupAudioTurnListener(pool, {
      groupId, turnId: next.turnId, authenticatedUser: { id: listenerMemberId }
    });
    await pool.query(
      "UPDATE group_memberships SET status = 'removed', updated_at = NOW() WHERE group_id = $1 AND eitaa_user_id = $2",
      [groupId, listenerMemberId]
    );
    const removalJob = await pool.query(
      "SELECT revocation_id, participant_identity, state FROM group_audio_revocation_outbox WHERE lease_id = $1",
      [next.leaseId]
    );
    assert.equal(removalJob.rowCount, 1, "membership removal must revoke that member's listener identity");
    assert.equal(removalJob.rows[0].participant_identity, nextListener.participant_identity);
    assert.equal(removalJob.rows[0].state, "pending");
    const memberRemovalJob = await pool.query(
      `UPDATE group_audio_revocation_outbox
       SET state = 'processing', claimed_at = NOW(), claim_token = gen_random_uuid()
       WHERE revocation_id = $1
       RETURNING revocation_id, claim_token`,
      [removalJob.rows[0].revocation_id]
    );
    assert.equal(memberRemovalJob.rowCount, 1);
    assert.equal(await completeAudioRevocationJob(pool, {
      revocationId: memberRemovalJob.rows[0].revocation_id,
      claimToken: memberRemovalJob.rows[0].claim_token
    }), true);
    const removedParticipant = await pool.query(
      "SELECT state FROM group_audio_turn_participants WHERE participant_id = $1",
      [nextListener.participant_id]
    );
    assert.equal(removedParticipant.rows[0].state, "revoked");
  } finally {
    await pool.query("DELETE FROM groups WHERE id = $1", [groupId]).catch(() => {});
    await pool.query("DELETE FROM group_audio_revocation_outbox WHERE group_id = $1", [groupId]).catch(() => {});
    await pool.query("DELETE FROM users WHERE eitaa_user_id = ANY($1::text[])", [[ownerId, firstId, secondId]]).catch(() => {});
    await pool.end();
  }
});


test("PostgreSQL refuses to activate a turn after its speaker participant is revoked", { skip: !enabled }, async () => {
  const pool = await createDatabasePool({ databaseUrl: process.env.DATABASE_URL, sslMode: "disable" });
  const groupId = crypto.randomUUID();
  const ownerId = newUserId(), speakerId = newUserId();
  try {
    await runMigrations(pool);
    await pool.query(
      "INSERT INTO users (eitaa_user_id, first_name) VALUES ($1, 'Owner'), ($2, 'Speaker')",
      [ownerId, speakerId]
    );
    await pool.query(
      `INSERT INTO groups (id, name, category, visibility, created_by, owner_id, max_members, status)
       VALUES ($1, 'Revoked speaker activation test', 'factory', 'private', $2, $2, 20, 'active')`,
      [groupId, ownerId]
    );
    await pool.query(
      `INSERT INTO group_memberships (group_id, eitaa_user_id, role, status)
       VALUES ($1, $2, 'owner', 'active'), ($1, $3, 'member', 'active')`,
      [groupId, ownerId, speakerId]
    );
    const turn = await createGroupAudioTurn(pool, {
      groupId, idempotencyKey: crypto.randomUUID(), authenticatedUser: { id: speakerId }
    });
    await pool.query(
      `UPDATE group_audio_turn_participants
       SET state = 'revoking', updated_at = NOW()
       WHERE turn_id = $1 AND role = 'speaker' AND state = 'active'`,
      [turn.turnId]
    );
    await assert.rejects(activateGroupAudioTurn(pool, {
      groupId, turnId: turn.turnId, leaseId: turn.leaseId,
      authenticatedUser: { id: speakerId }
    }), error => error instanceof GroupAudioTurnError && error.code === "speaker_participant_not_active");
    const turnState = await pool.query("SELECT state FROM group_audio_turns WHERE turn_id = $1", [turn.turnId]);
    assert.equal(turnState.rows[0].state, "creating");
    const revocation = await pool.query(
      "SELECT state, participant_identity FROM group_audio_revocation_outbox WHERE lease_id = $1",
      [turn.leaseId]
    );
    assert.equal(revocation.rowCount, 1);
    assert.equal(revocation.rows[0].state, "pending");
    assert.equal(revocation.rows[0].participant_identity, turn.participantIdentity);
  } finally {
    await pool.query("DELETE FROM groups WHERE id = $1", [groupId]).catch(() => {});
    await pool.query("DELETE FROM group_audio_revocation_outbox WHERE group_id = $1", [groupId]).catch(() => {});
    await pool.query("DELETE FROM users WHERE eitaa_user_id = ANY($1::text[])", [[ownerId, speakerId]]).catch(() => {});
    await pool.end();
  }
});


test("PostgreSQL turn renewal is bound to the active speaker and stops at 25 seconds", { skip: !enabled }, async () => {
  const pool = await createDatabasePool({ databaseUrl: process.env.DATABASE_URL, sslMode: "disable" });
  const groupId = crypto.randomUUID();
  const ownerId = newUserId(), speakerId = newUserId();
  try {
    await runMigrations(pool);
    await pool.query(
      "INSERT INTO users (eitaa_user_id, first_name) VALUES ($1, 'Owner'), ($2, 'Speaker')",
      [ownerId, speakerId]
    );
    await pool.query(
      `INSERT INTO groups (id, name, category, visibility, created_by, owner_id, max_members, status)
       VALUES ($1, 'Bounded audio renewal test', 'factory', 'private', $2, $2, 20, 'active')`,
      [groupId, ownerId]
    );
    await pool.query(
      `INSERT INTO group_memberships (group_id, eitaa_user_id, role, status)
       VALUES ($1, $2, 'owner', 'active'), ($1, $3, 'member', 'active')`,
      [groupId, ownerId, speakerId]
    );
    const turn = await createGroupAudioTurn(pool, {
      groupId, idempotencyKey: crypto.randomUUID(), authenticatedUser: { id: speakerId }
    });
    await activateGroupAudioTurn(pool, {
      groupId, turnId: turn.turnId, leaseId: turn.leaseId,
      authenticatedUser: { id: speakerId }
    });
    await pool.query(
      `UPDATE group_audio_turns SET created_at = NOW() - INTERVAL '20 seconds' WHERE turn_id = $1`,
      [turn.turnId]
    );
    await pool.query(
      `UPDATE group_audio_floors SET expires_at = NOW() + INTERVAL '1 minute' WHERE turn_id = $1`,
      [turn.turnId]
    );
    const renewed = await renewGroupAudioTurn(pool, {
      groupId, turnId: turn.turnId, leaseId: turn.leaseId,
      authenticatedUser: { id: speakerId }
    });
    assert.equal(renewed.roomName, turn.roomName);
    assert.equal(renewed.maximumTurnSeconds, 25);
    const bounded = await pool.query(
      `SELECT expires_at > NOW() AS still_valid,
              expires_at <= (SELECT created_at + INTERVAL '25 seconds'
                             FROM group_audio_turns WHERE turn_id = $1) AS within_turn_limit
       FROM group_audio_floors WHERE turn_id = $1`,
      [turn.turnId]
    );
    assert.equal(bounded.rows[0].still_valid, true);
    assert.equal(bounded.rows[0].within_turn_limit, true);

    await pool.query(
      `UPDATE group_audio_turns SET created_at = NOW() - INTERVAL '26 seconds' WHERE turn_id = $1`,
      [turn.turnId]
    );
    await pool.query(
      `UPDATE group_audio_floors SET expires_at = NOW() + INTERVAL '1 minute' WHERE turn_id = $1`,
      [turn.turnId]
    );
    await assert.rejects(renewGroupAudioTurn(pool, {
      groupId, turnId: turn.turnId, leaseId: turn.leaseId,
      authenticatedUser: { id: speakerId }
    }), error => error instanceof GroupAudioTurnError && error.code === "turn_not_renewable");
  } finally {
    await pool.query("DELETE FROM groups WHERE id = $1", [groupId]).catch(() => {});
    await pool.query("DELETE FROM group_audio_revocation_outbox WHERE group_id = $1", [groupId]).catch(() => {});
    await pool.query("DELETE FROM users WHERE eitaa_user_id = ANY($1::text[])", [[ownerId, speakerId]]).catch(() => {});
    await pool.end();
  }
});
