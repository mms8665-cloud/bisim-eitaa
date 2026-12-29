const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasExactKeys(value, keys) {
  return isPlainObject(value)
    && Object.keys(value).length === keys.length
    && keys.every(key => Object.hasOwn(value, key));
}

function errorStatus(code) {
  if ([
    "invalid_group_id", "invalid_turn_id", "invalid_lease_id",
    "invalid_idempotency_key", "invalid_queue_request_id", "invalid_request_body"
  ].includes(code)) return 400;
  if ([
    "actor_not_active_member", "audio_participant_not_authorized",
    "invalid_authenticated_user", "queue_offer_not_for_actor"
  ].includes(code)) return 403;
  if (["group_not_found", "turn_not_found", "queue_request_not_found"].includes(code)) return 404;
  if ([
    "group_not_active", "group_expired", "floor_busy", "floor_revocation_pending",
    "idempotency_key_conflict", "turn_not_renewable", "turn_not_activatable",
    "turn_not_active", "turn_not_provisionable", "turn_lease_expired",
    "turn_floor_not_found", "turn_lease_not_active",
    "participant_not_active", "speaker_participant_not_active",
    "audio_token_window_expired", "queue_offer_not_active", "queue_offer_expired"
  ].includes(code)) return 409;
  if ([
    "livekit_credentials_missing", "livekit_url_required",
    "database_not_configured", "livekit_room_provisioning_unconfirmed",
    "audio_participant_binding_invalid"
  ].includes(code)) return 503;
  return 503;
}

/**
 * Handles only the authenticated PTT HTTP routes. The authenticate callback
 * must resolve the bearer token through findSessionUser; request bodies never
 * supply the authenticated user, role, participant identity, or room name.
 */
export async function handleGroupAudioHttpRequest({
  request, response, pathname, audioService, authenticate, readJson, sendJson
}) {
  const match = /^\/api\/v1\/groups\/([^/]+)\/audio\/turns(?:\/([^/]+)\/(listen|renew|end))?$/.exec(pathname);
  if (!match) return false;

  if (request.method !== "POST") {
    sendJson(response, 405, { ok: false, error: "method_not_allowed" });
    return true;
  }
  if (!audioService) {
    sendJson(response, 503, { ok: false, error: "realtime_audio_not_enabled" });
    return true;
  }

  let user;
  try {
    user = await authenticate(request);
  } catch {
    sendJson(response, 503, { ok: false, error: "session_lookup_failed" });
    return true;
  }
  if (!user) {
    sendJson(response, 401, { ok: false, error: "session_invalid_or_expired" });
    return true;
  }

  const groupId = match[1];
  const turnId = match[2] ?? null;
  const operation = match[3] ?? "start";
  if (!UUID_PATTERN.test(groupId) || (turnId && !UUID_PATTERN.test(turnId))) {
    sendJson(response, 400, { ok: false, error: "invalid_audio_resource_id" });
    return true;
  }

  let body = {};
  if (operation === "start" || operation === "renew" || operation === "end") {
    try {
      body = await readJson(request, 4 * 1024);
    } catch (error) {
      const tooLarge = error?.message === "body_too_large";
      sendJson(response, tooLarge ? 413 : 400, {
        ok: false, error: tooLarge ? "body_too_large" : "invalid_json"
      });
      return true;
    }
  }

  try {
    let result;
    if (operation === "start") {
      if (!hasExactKeys(body, ["idempotencyKey", "queueRequestId"]) ||
          typeof body.idempotencyKey !== "string" ||
          !UUID_PATTERN.test(body.idempotencyKey) ||
          typeof body.queueRequestId !== "string" ||
          !UUID_PATTERN.test(body.queueRequestId)) {
        sendJson(response, 400, { ok: false, error: "invalid_audio_start_data" });
        return true;
      }
      result = await audioService.start({
        groupId, idempotencyKey: body.idempotencyKey,
        queueRequestId: body.queueRequestId, authenticatedUser: user
      });
      sendJson(response, result?.replayed === true ? 200 : 201, { ok: true, turn: result });
      return true;
    }

    if (operation === "listen") {
      result = await audioService.listen({ groupId, turnId, authenticatedUser: user });
      sendJson(response, 200, { ok: true, participant: result });
      return true;
    }

    if (!hasExactKeys(body, ["leaseId"]) ||
        typeof body.leaseId !== "string" || !UUID_PATTERN.test(body.leaseId)) {
      sendJson(response, 400, { ok: false, error: "invalid_audio_lease_data" });
      return true;
    }

    const input = { groupId, turnId, leaseId: body.leaseId, authenticatedUser: user };
    if (operation === "renew") {
      result = await audioService.renew(input);
      sendJson(response, 200, { ok: true, turn: result });
    } else {
      result = await audioService.end(input);
      sendJson(response, 200, { ok: true, ended: result?.ended === true });
    }
    return true;
  } catch (error) {
    const code = typeof error?.code === "string" ? error.code : "audio_request_failed";
    sendJson(response, errorStatus(code), { ok: false, error: code });
    return true;
  }
}
