const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function errorStatus(code) {
  if (["invalid_group_id", "invalid_authenticated_user"].includes(code)) {
    return code === "invalid_authenticated_user" ? 403 : 400;
  }
  if (code === "actor_not_active_member" || code === "queue_offer_not_for_actor") return 403;
  if (code === "group_not_found") return 404;
  if ([
    "group_not_active", "group_expired", "floor_busy", "floor_revocation_pending",
    "queue_offer_not_active", "queue_offer_expired"
  ].includes(code)) return 409;
  return 503;
}

/**
 * Authenticated FIFO queue endpoints.
 * POST /groups/:id/audio/queue       enqueue
 * GET  /groups/:id/audio/queue       poll own state / offer
 * POST /groups/:id/audio/queue/cancel cancel own queued/offered request
 */
export async function handleGroupAudioQueueHttpRequest({
  request, response, pathname, queueService, authenticate, sendJson
}) {
  const match = /^\/api\/v1\/groups\/([^/]+)\/audio\/queue(?:\/(cancel))?$/.exec(pathname);
  if (!match) return false;

  const operation = match[2] ? "cancel" : request.method === "GET" ? "status" : "enqueue";
  const expectedMethod = operation === "status" ? "GET" : "POST";
  if (request.method !== expectedMethod) {
    sendJson(response, 405, { ok: false, error: "method_not_allowed" });
    return true;
  }
  if (!queueService) {
    sendJson(response, 503, { ok: false, error: "audio_queue_not_enabled" });
    return true;
  }

  const groupId = match[1];
  if (!UUID_PATTERN.test(groupId)) {
    sendJson(response, 400, { ok: false, error: "invalid_group_id" });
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

  try {
    const input = { groupId, authenticatedUser: user };
    const result = operation === "enqueue"
      ? await queueService.enqueue(input)
      : operation === "cancel"
        ? await queueService.cancel(input)
        : await queueService.status(input);
    sendJson(response, 200, { ok: true, queue: result });
    return true;
  } catch (error) {
    const code = typeof error?.code === "string" ? error.code : "audio_queue_request_failed";
    sendJson(response, errorStatus(code), { ok: false, error: code });
    return true;
  }
}
