import { AccessToken } from "livekit-server-sdk";
import { TrackSource } from "@livekit/protocol";
import { GROUP_AUDIO_TURN_MAX_SECONDS } from "./group-audio-turn-repository.js";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export class LiveKitTokenIssuerError extends Error {
  constructor(code) {
    super(code);
    this.name = "LiveKitTokenIssuerError";
    this.code = code;
  }
}

function normalizeUuid(value, code) {
  if (typeof value !== "string" || !UUID_PATTERN.test(value)) {
    throw new LiveKitTokenIssuerError(code);
  }
  return value;
}

function normalizeUser(user) {
  if (!user || typeof user.id !== "string" ||
      !user.id.trim() || user.id.trim().length > 128) {
    throw new LiveKitTokenIssuerError("invalid_authenticated_user");
  }
  return user.id.trim();
}

function rollbackQuietly(client) {
  return client.query("ROLLBACK").catch(() => {});
}

/**
 * Creates a short-lived, least-privilege token for an already registered
 * participant in one exact active turn. Role, room and identity are read only
 * from locked PostgreSQL rows; no client-supplied role or identity is accepted.
 *
 * The database locks remain held until the JWT is signed and the transaction
 * commits, so group/member/turn/floor/participant transitions cannot race the
 * authorization read. The durable outbox is checked before issuing a token.
 */
export function createLiveKitTokenIssuer({
  apiKey = process.env.LIVEKIT_API_KEY,
  apiSecret = process.env.LIVEKIT_API_SECRET,
  now = Date.now,
  accessTokenFactory = (key, secret, options) => new AccessToken(key, secret, options),
  tokenSafetyMarginSeconds = 1
} = {}) {
  if (typeof apiKey !== "string" || !apiKey.trim() ||
      typeof apiSecret !== "string" || !apiSecret.trim()) {
    throw new LiveKitTokenIssuerError("livekit_credentials_missing");
  }
  if (typeof now !== "function" ||
      !Number.isInteger(tokenSafetyMarginSeconds) ||
      tokenSafetyMarginSeconds < 0 || tokenSafetyMarginSeconds > 5 ||
      typeof accessTokenFactory !== "function") {
    throw new LiveKitTokenIssuerError("livekit_token_issuer_configuration_invalid");
  }

  return async function issueGroupAudioTurnToken(pool, input) {
    if (!pool || typeof pool.connect !== "function") {
      throw new LiveKitTokenIssuerError("database_not_configured");
    }
    const groupId = normalizeUuid(input?.groupId, "invalid_group_id");
    const turnId = normalizeUuid(input?.turnId, "invalid_turn_id");
    const userId = normalizeUser(input?.authenticatedUser);
    const client = await pool.connect();

    try {
      await client.query("BEGIN");
      const result = await client.query(
        `SELECT p.participant_identity, p.role, p.room_name,
                t.turn_id,
                f.expires_at AS floor_expires_at,
                t.created_at + ($4::integer * INTERVAL '1 second') AS turn_expires_at
         FROM group_audio_turn_participants AS p
         JOIN group_audio_turns AS t
           ON t.turn_id = p.turn_id
          AND t.group_id = p.group_id
          AND t.lease_id = p.lease_id
          AND t.room_name = p.room_name
         JOIN group_audio_floors AS f
           ON f.turn_id = t.turn_id
          AND f.group_id = t.group_id
          AND f.lease_id = t.lease_id
          AND f.livekit_room_name = t.room_name
         JOIN groups AS g ON g.id = t.group_id
         JOIN group_memberships AS m
           ON m.group_id = p.group_id
          AND m.eitaa_user_id = p.member_eitaa_user_id
         WHERE p.turn_id = $1
           AND p.group_id = $2
           AND p.member_eitaa_user_id = $3
           AND p.state = 'active'
           AND t.state = 'active'
           AND g.status = 'active'
           AND g.expires_at > NOW()
           AND m.status = 'active'
           AND f.expires_at > NOW()
           AND t.created_at + ($4::integer * INTERVAL '1 second') > NOW()
           AND NOT EXISTS (
             SELECT 1
             FROM group_audio_revocation_outbox AS pending
             WHERE pending.turn_id = p.turn_id
               AND pending.participant_identity = p.participant_identity
               AND pending.state <> 'completed'
           )
           AND (
             p.role <> 'speaker'
             OR (
               f.holder_eitaa_user_id = p.member_eitaa_user_id
               AND f.livekit_participant_identity = p.participant_identity
               AND f.livekit_room_name = p.room_name
               AND t.participant_identity = p.participant_identity
             )
           )
         FOR UPDATE OF g, m, t, f, p`,
        [turnId, groupId, userId, GROUP_AUDIO_TURN_MAX_SECONDS]
      );

      const participant = result.rows[0];
      if (!participant) {
        throw new LiveKitTokenIssuerError("audio_participant_not_authorized");
      }
      if (!["speaker", "listener"].includes(participant.role) ||
          typeof participant.participant_identity !== "string" ||
          !/^bisim-[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(participant.participant_identity) ||
          typeof participant.room_name !== "string" ||
          !/^bisim-turn-[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(participant.room_name)) {
        throw new LiveKitTokenIssuerError("audio_participant_binding_invalid");
      }

      const turnDeadline = new Date(participant.turn_expires_at).getTime();
      const floorDeadline = new Date(participant.floor_expires_at).getTime();
      const deadline = Math.min(turnDeadline, floorDeadline);
      const ttlSeconds = Math.floor(
        (deadline - now()) / 1000
      ) - tokenSafetyMarginSeconds;
      if (!Number.isFinite(deadline) || !Number.isFinite(ttlSeconds) || ttlSeconds < 1) {
        throw new LiveKitTokenIssuerError("audio_token_window_expired");
      }

      const accessToken = accessTokenFactory(apiKey, apiSecret, {
        identity: participant.participant_identity,
        ttl: ttlSeconds
      });
      if (!accessToken || typeof accessToken.addGrant !== "function" ||
          typeof accessToken.toJwt !== "function") {
        throw new LiveKitTokenIssuerError("livekit_token_factory_invalid");
      }

      const isSpeaker = participant.role === "speaker";
      accessToken.addGrant({
        roomJoin: true,
        room: participant.room_name,
        canPublish: isSpeaker,
        canSubscribe: true,
        canPublishData: false,
        canUpdateOwnMetadata: false,
        roomAdmin: false,
        roomCreate: false,
        roomList: false,
        ...(isSpeaker ? { canPublishSources: [TrackSource.MICROPHONE] } : {})
      });

      const token = await accessToken.toJwt();
      if (typeof token !== "string" || !token) {
        throw new LiveKitTokenIssuerError("livekit_token_signing_failed");
      }
      await client.query("COMMIT");

      return {
        token,
        roomName: participant.room_name,
        role: participant.role,
        tokenTtlSeconds: ttlSeconds,
        tokenExpiresAt: new Date(now() + ttlSeconds * 1000).toISOString()
      };
    } catch (error) {
      await rollbackQuietly(client);
      throw error;
    } finally {
      client.release();
    }
  };
}
