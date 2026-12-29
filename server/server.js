import http from "node:http";
import { validateEitaaInitData } from "./auth.js";
import { deliverWelcomeMessage } from "./welcome-message.js";
import { evaluateEitaaBootstrapOrigin } from "./eitaa-bootstrap-origin.js";
import { checkDatabase, createDatabasePool } from "./database.js";
import { createSessionInDatabase, findSessionUser, getBearerToken, revokeSession } from "./sessions-repository.js";
import { createGroupInDatabase, findGroupOwnedByUser, listDiscoverableGroups, GroupPersistenceError } from "./groups-repository.js";
import { acceptGroupInvite, createGroupInvite, GroupInviteError } from "./invites-repository.js";
import { createMembershipRequest, decideMembershipRequest, listPendingMembershipRequests, MembershipRequestError } from "./membership-requests-repository.js";
import { GroupMembersError, listActiveGroupMembers } from "./group-members-repository.js";
import { MemberManagementError, manageGroupMember, leaveGroup, listBannedGroupMembers, listRemovedGroupMembers } from "./member-management-repository.js";
import { deleteAccountAndOwnedGroups, AccountDeletionError } from "./account-deletion-repository.js";
import { listUserNotifications, markUserNotificationRead, NotificationError } from "./notifications-repository.js";

const PORT = Number(process.env.PORT || 3000);
const EITAA_APP_TOKEN = process.env.EITAA_APP_TOKEN || "";
const ALLOWED_ORIGINS = new Set(
  (process.env.ALLOWED_ORIGINS || "https://mms8665-cloud.github.io")
    .split(",").map((value) => value.trim()).filter(Boolean)
);
const databasePool = await createDatabasePool();

function sendJson(response, status, payload) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "X-Frame-Options": "DENY",
    "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'"
  });
  response.end(JSON.stringify(payload));
}

function getMemberListOffset(request) {
  const url = new URL(request.url || "/", "http://localhost");
  const values = url.searchParams.getAll("offset");
  if (values.length > 1) return null;
  if (values.length === 0) return 0;
  if (!/^(0|[1-9][0-9]{0,5})$/.test(values[0])) return null;
  const offset = Number(values[0]);
  return Number.isSafeInteger(offset) && offset <= 100_000 ? offset : null;
}

async function readJson(request, maxBytes = 16 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBytes) throw new Error("body_too_large");
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw new Error("invalid_json"); }
}

const server = http.createServer(async (request, response) => {
  const origin = request.headers.origin;
  if (origin && ALLOWED_ORIGINS.has(origin)) {
    response.setHeader("Access-Control-Allow-Origin", origin);
    response.setHeader("Vary", "Origin");
    response.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    response.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  }

  if (request.method === "OPTIONS") {
    if (origin && !ALLOWED_ORIGINS.has(origin)) {
      return sendJson(response, 403, { ok: false, error: "origin_not_allowed" });
    }
    response.writeHead(204);
    return response.end();
  }

  if (request.url === "/health" && request.method === "GET") {
    return sendJson(response, 200, {
      ok: true, service: "bisim-eitaa-server", status: "running"
    });
  }

  if (request.url === "/health/ready" && request.method === "GET") {
    if (!databasePool) {
      return sendJson(response, 503, {
        ok: false, status: "not_ready", database: "not_configured"
      });
    }
    try {
      await checkDatabase(databasePool);
      return sendJson(response, 200, { ok: true, status: "ready", database: "connected" });
    } catch {
      return sendJson(response, 503, {
        ok: false, status: "not_ready", database: "unavailable"
      });
    }
  }

  if (request.url === "/api/v1/status" && request.method === "GET") {
    return sendJson(response, 200, {
      ok: true,
      service: "bisim-eitaa",
      apiVersion: 1,
      stage: "group-member-management",
      authentication: EITAA_APP_TOKEN ? "configured" : "not_configured",
      database: databasePool ? "configured" : "not_configured",
      sessions: databasePool ? "available" : "waiting_for_database",
      realtimeAudio: "not_implemented"
    });
  }

  if (request.url === "/api/v1/auth/eitaa" && request.method === "POST") {
    const originDecision = evaluateEitaaBootstrapOrigin(request, ALLOWED_ORIGINS);
    if (!originDecision.allowed) {
      return sendJson(response, originDecision.status, {
        ok: false, error: originDecision.error
      });
    }
    if (!EITAA_APP_TOKEN) {
      return sendJson(response, 503, { ok: false, error: "auth_not_configured" });
    }
    let body;
    try { body = await readJson(request); }
    catch (error) {
      const tooLarge = error.message === "body_too_large";
      return sendJson(response, tooLarge ? 413 : 400, {
        ok: false, error: tooLarge ? "body_too_large" : "invalid_json"
      });
    }

    const result = validateEitaaInitData(body?.initData, EITAA_APP_TOKEN);
    if (!result.valid) {
      return sendJson(response, 401, { ok: false, error: result.error });
    }
    if (!databasePool) {
      return sendJson(response, 503, { ok: false, error: "database_not_configured" });
    }
    try {
      const session = await createSessionInDatabase(databasePool, result.user);
      return sendJson(response, 200, {
        ok: true,
        authenticated: true,
        user: result.user,
        startParam: result.startParam,
        isNewUser: session.isNewUser,
        welcomeMessageStatus: session.welcomeMessageStatus,
        session: { token: session.token, expiresAt: session.expiresAt, expiresIn: session.expiresIn }
      });
    } catch {
      return sendJson(response, 503, { ok: false, error: "session_creation_failed" });
    }
  }

  const requestPath = (request.url || "/").split("?")[0];
  if (requestPath === "/api/v1/me/notifications" && request.method === "GET") {
    const token = getBearerToken(request);
    if (!token) return sendJson(response, 401, { ok: false, error: "session_required" });
    if (!databasePool) return sendJson(response, 503, { ok: false, error: "database_not_configured" });
    let user;
    try { user = await findSessionUser(databasePool, token); }
    catch { return sendJson(response, 503, { ok: false, error: "session_lookup_failed" }); }
    if (!user) return sendJson(response, 401, { ok: false, error: "session_invalid_or_expired" });
    try {
      const notifications = await listUserNotifications(databasePool, user);
      return sendJson(response, 200, { ok: true, notifications });
    } catch (error) {
      if (error instanceof NotificationError && error.code === "database_not_configured") {
        return sendJson(response, 503, { ok: false, error: error.code });
      }
      return sendJson(response, 503, { ok: false, error: "notifications_lookup_failed" });
    }
  }

  const notificationReadMatch = /^\/api\/v1\/me\/notifications\/([^/]+)\/read$/.exec(requestPath);
  if (notificationReadMatch && request.method === "POST") {
    const token = getBearerToken(request);
    if (!token) return sendJson(response, 401, { ok: false, error: "session_required" });
    if (!databasePool) return sendJson(response, 503, { ok: false, error: "database_not_configured" });
    let user;
    try { user = await findSessionUser(databasePool, token); }
    catch { return sendJson(response, 503, { ok: false, error: "session_lookup_failed" }); }
    if (!user) return sendJson(response, 401, { ok: false, error: "session_invalid_or_expired" });
    try {
      const notification = await markUserNotificationRead(databasePool, user, notificationReadMatch[1]);
      if (!notification) return sendJson(response, 404, { ok: false, error: "notification_not_found" });
      return sendJson(response, 200, { ok: true, notification });
    } catch (error) {
      if (error instanceof NotificationError && error.code === "invalid_notification_id") {
        return sendJson(response, 400, { ok: false, error: error.code });
      }
      return sendJson(response, 503, { ok: false, error: "notification_update_failed" });
    }
  }


  if (requestPath === "/api/v1/me/welcome-message") {
    if (request.method !== "POST") {
      return sendJson(response, 405, { ok: false, error: "method_not_allowed" });
    }
    const token = getBearerToken(request);
    if (!token) return sendJson(response, 401, { ok: false, error: "session_required" });
    if (!databasePool) {
      return sendJson(response, 503, { ok: false, error: "database_not_configured" });
    }

    let user;
    try {
      user = await findSessionUser(databasePool, token);
    } catch {
      return sendJson(response, 503, { ok: false, error: "session_lookup_failed" });
    }
    if (!user) {
      return sendJson(response, 401, { ok: false, error: "session_invalid_or_expired" });
    }

    try {
      const result = await deliverWelcomeMessage(databasePool, {
        user,
        appToken: EITAA_APP_TOKEN
      });
      if (result.ok) return sendJson(response, 200, { ok: true, ...result });

      const status = result.error === "welcome_message_not_configured" ||
        result.error === "database_not_configured" ? 503 :
        result.error === "welcome_message_in_progress" ||
        result.error === "welcome_message_not_eligible" ? 409 :
        result.error === "account_not_found" ? 404 :
        502;
      return sendJson(response, status, { ok: false, error: result.error });
    } catch {
      return sendJson(response, 503, { ok: false, error: "welcome_message_failed" });
    }
  }

  if (requestPath === "/api/v1/groups/discover") {
    if (request.method !== "GET") {
      return sendJson(response, 405, { ok: false, error: "method_not_allowed" });
    }
    const url = new URL(request.url || "/", "http://localhost");
    const query = url.searchParams.get("q") || "";
    const offset = getMemberListOffset(request);
    if (url.searchParams.getAll("q").length > 1 || query.length > 60 ||
        url.searchParams.getAll("offset").length > 1 || offset === null) {
      return sendJson(response, 400, { ok: false, error: "invalid_group_search" });
    }
    if (!databasePool) {
      return sendJson(response, 503, { ok: false, error: "database_not_configured" });
    }
    try {
      const page = await listDiscoverableGroups(databasePool, { query, limit: 20, offset });
      return sendJson(response, 200, { ok: true, ...page });
    } catch (error) {
      if (error instanceof GroupPersistenceError && error.code === "invalid_group_search") {
        return sendJson(response, 400, { ok: false, error: error.code });
      }
      return sendJson(response, 503, { ok: false, error: "group_discovery_failed" });
    }
  }
  const inviteCreateMatch = /^\/api\/v1\/groups\/([^/]+)\/invites$/.exec(requestPath);

  if (inviteCreateMatch) {
    if (request.method !== "POST") {
      return sendJson(response, 405, { ok: false, error: "method_not_allowed" });
    }
    const token = getBearerToken(request);
    if (!token) return sendJson(response, 401, { ok: false, error: "session_required" });
    if (!databasePool) {
      return sendJson(response, 503, { ok: false, error: "database_not_configured" });
    }

    let user;
    try {
      user = await findSessionUser(databasePool, token);
    } catch {
      return sendJson(response, 503, { ok: false, error: "session_lookup_failed" });
    }
    if (!user) {
      return sendJson(response, 401, { ok: false, error: "session_invalid_or_expired" });
    }

    let body;
    try { body = await readJson(request); }
    catch (error) {
      const tooLarge = error.message === "body_too_large";
      return sendJson(response, tooLarge ? 413 : 400, {
        ok: false, error: tooLarge ? "body_too_large" : "invalid_json"
      });
    }
    if (!body || typeof body !== "object" || Array.isArray(body) ||
        Object.keys(body).length !== 1 ||
        !Object.hasOwn(body, "invitedEitaaUserId")) {
      return sendJson(response, 400, { ok: false, error: "invalid_invite_data" });
    }

    try {
      const invitation = await createGroupInvite(databasePool, {
        groupId: inviteCreateMatch[1],
        authenticatedUser: user,
        invitedEitaaUserId: body.invitedEitaaUserId
      });
      return sendJson(response, 201, { ok: true, invitation });
    } catch (error) {
      if (error instanceof GroupInviteError) {
        const code = error.code;
        const status = [
          "invalid_group_id", "invalid_invited_user_id", "cannot_invite_self"
        ].includes(code) ? 400 :
          ["invite_permission_denied", "member_banned"].includes(code) ? 403 :
          code === "group_not_found" ? 404 :
          ["group_not_active", "group_expired", "already_member"].includes(code) ? 409 :
          code === "database_not_configured" ? 503 : 503;
        return sendJson(response, status, { ok: false, error: code });
      }
      return sendJson(response, 503, { ok: false, error: "invite_creation_failed" });
    }
  }

  if (requestPath === "/api/v1/invites/accept") {
    if (request.method !== "POST") {
      return sendJson(response, 405, { ok: false, error: "method_not_allowed" });
    }
    const token = getBearerToken(request);
    if (!token) return sendJson(response, 401, { ok: false, error: "session_required" });
    if (!databasePool) {
      return sendJson(response, 503, { ok: false, error: "database_not_configured" });
    }

    let user;
    try {
      user = await findSessionUser(databasePool, token);
    } catch {
      return sendJson(response, 503, { ok: false, error: "session_lookup_failed" });
    }
    if (!user) {
      return sendJson(response, 401, { ok: false, error: "session_invalid_or_expired" });
    }

    let body;
    try { body = await readJson(request); }
    catch (error) {
      const tooLarge = error.message === "body_too_large";
      return sendJson(response, tooLarge ? 413 : 400, {
        ok: false, error: tooLarge ? "body_too_large" : "invalid_json"
      });
    }
    if (!body || typeof body !== "object" || Array.isArray(body) ||
        Object.keys(body).length !== 1 || !Object.hasOwn(body, "token")) {
      return sendJson(response, 400, { ok: false, error: "invalid_invite_data" });
    }

    try {
      const membership = await acceptGroupInvite(databasePool, {
        authenticatedUser: user,
        token: body.token
      });
      return sendJson(response, 200, { ok: true, membership });
    } catch (error) {
      if (error instanceof GroupInviteError) {
        const code = error.code;
        const status = code === "invalid_invite_token" ? 400 :
          ["invite_wrong_account", "member_banned"].includes(code) ? 403 :
          code === "invite_not_found" ? 404 :
          ["invite_already_used", "invite_expired", "group_not_active",
            "already_member", "group_full", "group_expired"].includes(code) ? 409 :
          code === "database_not_configured" ? 503 : 503;
        return sendJson(response, status, { ok: false, error: code });
      }
      return sendJson(response, 503, { ok: false, error: "invite_acceptance_failed" });
    }
  }

  const membershipDecisionMatch = /^\/api\/v1\/groups\/([^/]+)\/requests\/([^/]+)\/decision$/.exec(requestPath);
  if (membershipDecisionMatch) {
    if (request.method !== "POST") {
      return sendJson(response, 405, { ok: false, error: "method_not_allowed" });
    }
    const token = getBearerToken(request);
    if (!token) return sendJson(response, 401, { ok: false, error: "session_required" });
    if (!databasePool) {
      return sendJson(response, 503, { ok: false, error: "database_not_configured" });
    }

    let user;
    try {
      user = await findSessionUser(databasePool, token);
    } catch {
      return sendJson(response, 503, { ok: false, error: "session_lookup_failed" });
    }
    if (!user) {
      return sendJson(response, 401, { ok: false, error: "session_invalid_or_expired" });
    }

    let body;
    try { body = await readJson(request); }
    catch (error) {
      const tooLarge = error.message === "body_too_large";
      return sendJson(response, tooLarge ? 413 : 400, {
        ok: false, error: tooLarge ? "body_too_large" : "invalid_json"
      });
    }
    if (!body || typeof body !== "object" || Array.isArray(body) ||
        Object.keys(body).length !== 1 || !Object.hasOwn(body, "decision")) {
      return sendJson(response, 400, { ok: false, error: "invalid_request_decision" });
    }

    try {
      const result = await decideMembershipRequest(databasePool, {
        groupId: membershipDecisionMatch[1],
        requestId: membershipDecisionMatch[2],
        decision: body.decision,
        authenticatedUser: user
      });
      return sendJson(response, 200, { ok: true, request: result });
    } catch (error) {
      if (error instanceof MembershipRequestError) {
        const code = error.code;
        const status = [
          "invalid_group_id", "invalid_request_id", "invalid_request_decision"
        ].includes(code) ? 400 :
          ["request_permission_denied", "member_banned"].includes(code) ? 403 :
          ["group_not_found", "request_not_found"].includes(code) ? 404 :
          ["group_not_active", "group_expired", "request_already_decided", "group_full"].includes(code) ? 409 :
          503;
        return sendJson(response, status, { ok: false, error: code });
      }
      return sendJson(response, 503, { ok: false, error: "membership_request_decision_failed" });
    }
  }

  const membershipRequestsMatch = /^\/api\/v1\/groups\/([^/]+)\/requests$/.exec(requestPath);
  if (membershipRequestsMatch) {
    if (request.method !== "GET" && request.method !== "POST") {
      return sendJson(response, 405, { ok: false, error: "method_not_allowed" });
    }
    const offset = request.method === "GET" ? getMemberListOffset(request) : 0;
    if (request.method === "GET" && offset === null) {
      return sendJson(response, 400, { ok: false, error: "invalid_membership_request_pagination" });
    }
    const token = getBearerToken(request);
    if (!token) return sendJson(response, 401, { ok: false, error: "session_required" });
    if (!databasePool) {
      return sendJson(response, 503, { ok: false, error: "database_not_configured" });
    }

    let user;
    try {
      user = await findSessionUser(databasePool, token);
    } catch {
      return sendJson(response, 503, { ok: false, error: "session_lookup_failed" });
    }
    if (!user) {
      return sendJson(response, 401, { ok: false, error: "session_invalid_or_expired" });
    }

    try {
      if (request.method === "GET") {
        const result = await listPendingMembershipRequests(databasePool, {
          groupId: membershipRequestsMatch[1],
          authenticatedUser: user,
          offset
        });
        return sendJson(response, 200, { ok: true, ...result });
      }

      const result = await createMembershipRequest(databasePool, {
        groupId: membershipRequestsMatch[1],
        authenticatedUser: user
      });
      return sendJson(response, result.alreadyPending ? 200 : 201, {
        ok: true,
        request: result
      });
    } catch (error) {
      if (error instanceof MembershipRequestError) {
        const code = error.code;
        const status = ["invalid_group_id"].includes(code) ? 400 :
          ["request_permission_denied", "member_banned"].includes(code) ? 403 :
          code === "group_not_found" ? 404 :
          ["group_not_active", "group_expired", "group_not_open_for_requests",
            "already_member", "group_full"].includes(code) ? 409 :
          503;
        return sendJson(response, status, { ok: false, error: code });
      }
      return sendJson(response, 503, { ok: false, error: "membership_request_failed" });
    }
  }

  const leaveGroupMatch = /^\/api\/v1\/groups\/([^/]+)\/leave$/.exec(requestPath);
  if (leaveGroupMatch) {
    if (request.method !== "POST") {
      return sendJson(response, 405, { ok: false, error: "method_not_allowed" });
    }
    const token = getBearerToken(request);
    if (!token) return sendJson(response, 401, { ok: false, error: "session_required" });
    if (!databasePool) return sendJson(response, 503, { ok: false, error: "database_not_configured" });
    let user;
    try { user = await findSessionUser(databasePool, token); }
    catch { return sendJson(response, 503, { ok: false, error: "session_lookup_failed" }); }
    if (!user) return sendJson(response, 401, { ok: false, error: "session_invalid_or_expired" });
    try {
      const result = await leaveGroup(databasePool, {
        groupId: leaveGroupMatch[1], authenticatedUser: user
      });
      return sendJson(response, 200, { ok: true, ...result });
    } catch (error) {
      if (error instanceof MemberManagementError) {
        const code = error.code;
        const status = code === "invalid_group_id" ? 400 :
          code === "owner_must_transfer_first" ? 403 :
          code === "actor_not_active_member" ? 403 :
          code === "group_not_found" ? 404 :
          ["group_not_active", "group_expired"].includes(code) ? 409 : 503;
        return sendJson(response, status, { ok: false, error: code });
      }
      return sendJson(response, 503, { ok: false, error: "group_leave_failed" });
    }
  }

  const removedMembersMatch = /^\/api\/v1\/groups\/([^/]+)\/removed-members$/.exec(requestPath);
  if (removedMembersMatch) {
    if (request.method !== "GET") {
      return sendJson(response, 405, { ok: false, error: "method_not_allowed" });
    }
    const offset = getMemberListOffset(request);
    if (offset === null) return sendJson(response, 400, { ok: false, error: "invalid_member_list_pagination" });
    const token = getBearerToken(request);
    if (!token) return sendJson(response, 401, { ok: false, error: "session_required" });
    if (!databasePool) return sendJson(response, 503, { ok: false, error: "database_not_configured" });
    let user;
    try { user = await findSessionUser(databasePool, token); }
    catch { return sendJson(response, 503, { ok: false, error: "session_lookup_failed" }); }
    if (!user) return sendJson(response, 401, { ok: false, error: "session_invalid_or_expired" });
    try {
      const result = await listRemovedGroupMembers(databasePool, {
        groupId: removedMembersMatch[1], authenticatedUser: user, offset
      });
      return sendJson(response, 200, { ok: true, ...result });
    } catch (error) {
      if (error instanceof MemberManagementError) {
        const status = ["invalid_group_id", "invalid_member_list_pagination"].includes(error.code) ? 400 :
          error.code === "group_not_found" ? 404 :
          error.code === "group_expired" ? 409 :
          error.code === "removed_members_permission_denied" ? 403 : 503;
        return sendJson(response, status, { ok: false, error: error.code });
      }
      return sendJson(response, 503, { ok: false, error: "removed_members_lookup_failed" });
    }
  }

  const bannedMembersMatch = /^\/api\/v1\/groups\/([^/]+)\/banned-members$/.exec(requestPath);
  if (bannedMembersMatch) {
    if (request.method !== "GET") {
      return sendJson(response, 405, { ok: false, error: "method_not_allowed" });
    }
    const offset = getMemberListOffset(request);
    if (offset === null) return sendJson(response, 400, { ok: false, error: "invalid_member_list_pagination" });
    const token = getBearerToken(request);
    if (!token) return sendJson(response, 401, { ok: false, error: "session_required" });
    if (!databasePool) return sendJson(response, 503, { ok: false, error: "database_not_configured" });
    let user;
    try { user = await findSessionUser(databasePool, token); }
    catch { return sendJson(response, 503, { ok: false, error: "session_lookup_failed" }); }
    if (!user) return sendJson(response, 401, { ok: false, error: "session_invalid_or_expired" });
    try {
      const result = await listBannedGroupMembers(databasePool, {
        groupId: bannedMembersMatch[1], authenticatedUser: user, offset
      });
      return sendJson(response, 200, { ok: true, ...result });
    } catch (error) {
      if (error instanceof MemberManagementError) {
        const status = ["invalid_group_id", "invalid_member_list_pagination"].includes(error.code) ? 400 :
          error.code === "group_not_found" ? 404 :
          error.code === "group_expired" ? 409 :
          error.code === "banned_members_permission_denied" ? 403 : 503;
        return sendJson(response, status, { ok: false, error: error.code });
      }
      return sendJson(response, 503, { ok: false, error: "banned_members_lookup_failed" });
    }
  }

  const memberActionMatch = /^\/api\/v1\/groups\/([^/]+)\/members\/([^/]+)\/action$/.exec(requestPath);
  if (memberActionMatch) {
    if (request.method !== "POST") {
      return sendJson(response, 405, { ok: false, error: "method_not_allowed" });
    }
    const token = getBearerToken(request);
    if (!token) return sendJson(response, 401, { ok: false, error: "session_required" });
    if (!databasePool) {
      return sendJson(response, 503, { ok: false, error: "database_not_configured" });
    }
    let user;
    try { user = await findSessionUser(databasePool, token); }
    catch { return sendJson(response, 503, { ok: false, error: "session_lookup_failed" }); }
    if (!user) return sendJson(response, 401, { ok: false, error: "session_invalid_or_expired" });

    let body;
    try { body = await readJson(request); }
    catch (error) {
      const tooLarge = error.message === "body_too_large";
      return sendJson(response, tooLarge ? 413 : 400, {
        ok: false, error: tooLarge ? "body_too_large" : "invalid_json"
      });
    }
    if (!body || typeof body !== "object" || Array.isArray(body) ||
        Object.keys(body).length !== 1 || !Object.hasOwn(body, "action")) {
      return sendJson(response, 400, { ok: false, error: "invalid_member_action" });
    }
    let targetEitaaUserId;
    try { targetEitaaUserId = decodeURIComponent(memberActionMatch[2]); }
    catch { return sendJson(response, 400, { ok: false, error: "invalid_target_user_id" }); }

    try {
      const result = await manageGroupMember(databasePool, {
        groupId: memberActionMatch[1], targetEitaaUserId,
        action: body.action, authenticatedUser: user
      });
      return sendJson(response, 200, { ok: true, result });
    } catch (error) {
      if (error instanceof MemberManagementError) {
        const code = error.code;
        const status = [
          "invalid_group_id", "invalid_target_user_id", "invalid_member_action",
          "cannot_manage_self"
        ].includes(code) ? 400 :
          [
            "member_management_permission_denied", "actor_not_active_member",
            "owner_only_action", "deputy_cannot_manage_manager",
            "cannot_manage_group_owner"
          ].includes(code) ? 403 :
          ["group_not_found", "target_not_found"].includes(code) ? 404 :
          [
            "group_not_active", "group_expired", "target_not_active", "target_not_banned",
            "target_not_ordinary_member", "target_not_deputy",
            "owner_transfer_requires_active_deputy", "deputy_limit_reached",
            "target_already_owns_free_group"
          ].includes(code) ? 409 : 503;
        return sendJson(response, status, { ok: false, error: code });
      }
      return sendJson(response, 503, { ok: false, error: "member_management_failed" });
    }
  }

  const groupMembersMatch = /^\/api\/v1\/groups\/([^/]+)\/members$/.exec(requestPath);
  if (groupMembersMatch) {
    if (request.method !== "GET") {
      return sendJson(response, 405, { ok: false, error: "method_not_allowed" });
    }
    const token = getBearerToken(request);
    if (!token) return sendJson(response, 401, { ok: false, error: "session_required" });
    if (!databasePool) {
      return sendJson(response, 503, { ok: false, error: "database_not_configured" });
    }

    let user;
    try {
      user = await findSessionUser(databasePool, token);
    } catch {
      return sendJson(response, 503, { ok: false, error: "session_lookup_failed" });
    }
    if (!user) {
      return sendJson(response, 401, { ok: false, error: "session_invalid_or_expired" });
    }

    try {
      const roster = await listActiveGroupMembers(databasePool, {
        groupId: groupMembersMatch[1],
        authenticatedUser: user
      });
      if (!roster) {
        return sendJson(response, 404, { ok: false, error: "group_not_found_or_not_member" });
      }
      return sendJson(response, 200, { ok: true, roster });
    } catch (error) {
      if (error instanceof GroupMembersError && error.code === "invalid_group_id") {
        return sendJson(response, 400, { ok: false, error: error.code });
      }
      return sendJson(response, 503, { ok: false, error: "group_members_lookup_failed" });
    }
  }

  if (request.url === "/api/v1/groups/mine" && request.method === "GET") {
    const token = getBearerToken(request);
    if (!token) return sendJson(response, 401, { ok: false, error: "session_required" });
    if (!databasePool) {
      return sendJson(response, 503, { ok: false, error: "database_not_configured" });
    }

    let user;
    try {
      user = await findSessionUser(databasePool, token);
    } catch {
      return sendJson(response, 503, { ok: false, error: "session_lookup_failed" });
    }
    if (!user) {
      return sendJson(response, 401, { ok: false, error: "session_invalid_or_expired" });
    }

    try {
      const group = await findGroupOwnedByUser(databasePool, user);
      return sendJson(response, 200, { ok: true, group });
    } catch (error) {
      if (error instanceof GroupPersistenceError &&
          error.code === "database_not_configured") {
        return sendJson(response, 503, { ok: false, error: error.code });
      }
      return sendJson(response, 503, { ok: false, error: "group_lookup_failed" });
    }
  }

  if (request.url === "/api/v1/groups" && request.method === "POST") {
    const token = getBearerToken(request);
    if (!token) return sendJson(response, 401, { ok: false, error: "session_required" });
    if (!databasePool) {
      return sendJson(response, 503, { ok: false, error: "database_not_configured" });
    }

    let user;
    try {
      user = await findSessionUser(databasePool, token);
    } catch {
      return sendJson(response, 503, { ok: false, error: "session_lookup_failed" });
    }
    if (!user) {
      return sendJson(response, 401, { ok: false, error: "session_invalid_or_expired" });
    }

    let body;
    try { body = await readJson(request); }
    catch (error) {
      const tooLarge = error.message === "body_too_large";
      return sendJson(response, tooLarge ? 413 : 400, {
        ok: false, error: tooLarge ? "body_too_large" : "invalid_json"
      });
    }
    if (!body || typeof body !== "object" || Array.isArray(body) ||
        Object.keys(body).some((key) => !["name", "category", "visibility"].includes(key))) {
      return sendJson(response, 400, { ok: false, error: "invalid_group_data" });
    }

    try {
      const group = await createGroupInDatabase(databasePool, {
        authenticatedUser: user,
        name: body.name,
        category: body.category,
        visibility: body.visibility
      });
      return sendJson(response, 201, { ok: true, group });
    } catch (error) {
      if (error instanceof GroupPersistenceError) {
        if (error.code === "group_creation_limit_reached") {
          return sendJson(response, 409, { ok: false, error: error.code });
        }
        if (error.code === "invalid_group_data" ||
            error.code === "invalid_owner_id" ||
            error.code === "invalid_group_name" ||
            error.code === "invalid_group_category" ||
            error.code === "invalid_group_visibility") {
          return sendJson(response, 400, { ok: false, error: error.code });
        }
        if (error.code === "database_not_configured") {
          return sendJson(response, 503, { ok: false, error: error.code });
        }
      }
      return sendJson(response, 503, { ok: false, error: "group_creation_failed" });
    }
  }

  if (requestPath === "/api/v1/me/delete" && request.method === "POST") {
    if (!databasePool) {
      return sendJson(response, 503, { ok: false, error: "database_not_configured" });
    }
    const token = getBearerToken(request);
    if (!token) return sendJson(response, 401, { ok: false, error: "session_required" });

    let user;
    try {
      user = await findSessionUser(databasePool, token);
    } catch {
      return sendJson(response, 503, { ok: false, error: "session_lookup_failed" });
    }
    if (!user) return sendJson(response, 401, { ok: false, error: "session_invalid_or_expired" });

    let body;
    try {
      body = await readJson(request);
    } catch (error) {
      const tooLarge = error.message === "body_too_large";
      return sendJson(response, tooLarge ? 413 : 400, {
        ok: false, error: tooLarge ? "request_body_too_large" : "invalid_json"
      });
    }
    if (!body || typeof body !== "object" || Array.isArray(body) ||
        Object.keys(body).length !== 1 || body.confirm !== true) {
      return sendJson(response, 400, { ok: false, error: "account_deletion_confirmation_required" });
    }

    try {
      const result = await deleteAccountAndOwnedGroups(databasePool, user);
      if (!result.deleted) {
        return sendJson(response, 404, { ok: false, error: "account_not_found" });
      }
      return sendJson(response, 200, { ok: true, accountDeleted: true, ownedGroupsDeleted: true });
    } catch (error) {
      if (error instanceof AccountDeletionError &&
          error.code === "database_not_configured") {
        return sendJson(response, 503, { ok: false, error: error.code });
      }
      return sendJson(response, 503, { ok: false, error: "account_deletion_failed" });
    }
  }

  if (request.url === "/api/v1/me" && request.method === "GET") {
    if (!databasePool) {
      return sendJson(response, 503, { ok: false, error: "database_not_configured" });
    }
    const token = getBearerToken(request);
    if (!token) return sendJson(response, 401, { ok: false, error: "session_required" });
    try {
      const user = await findSessionUser(databasePool, token);
      if (!user) return sendJson(response, 401, { ok: false, error: "session_invalid_or_expired" });
      return sendJson(response, 200, { ok: true, user });
    } catch {
      return sendJson(response, 503, { ok: false, error: "session_lookup_failed" });
    }
  }

  if (request.url === "/api/v1/auth/logout" && request.method === "POST") {
    if (!databasePool) {
      return sendJson(response, 503, { ok: false, error: "database_not_configured" });
    }
    const token = getBearerToken(request);
    if (!token) return sendJson(response, 401, { ok: false, error: "session_required" });
    try {
      await revokeSession(databasePool, token);
      return sendJson(response, 200, { ok: true, loggedOut: true });
    } catch {
      return sendJson(response, 503, { ok: false, error: "session_logout_failed" });
    }
  }

  if (request.url === "/health" || request.url === "/health/ready" ||
      request.url === "/api/v1/status" || request.url === "/api/v1/auth/eitaa" ||
      request.url === "/api/v1/me" || requestPath === "/api/v1/me/delete" || request.url === "/api/v1/auth/logout" ||
      request.url === "/api/v1/groups" || request.url === "/api/v1/groups/mine" ||
      requestPath === "/api/v1/me/notifications" ||
      request.url === "/api/v1/invites/accept") {
    return sendJson(response, 405, { ok: false, error: "method_not_allowed" });
  }
  if (request.method !== "GET" && request.method !== "POST") {
    return sendJson(response, 405, { ok: false, error: "method_not_allowed" });
  }
  return sendJson(response, 404, { ok: false, error: "not_found" });
});

// Bound slow headers and request bodies to reduce slow-client resource exhaustion.
server.headersTimeout = 15_000;
server.requestTimeout = 30_000;
server.keepAliveTimeout = 5_000;
server.maxHeadersCount = 100;

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Bisim Eitaa API listening on port ${PORT}`);
});

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  server.close(async () => {
    if (databasePool) {
      try { await databasePool.end(); }
      catch { process.exitCode = 1; }
    }
  });
  setTimeout(() => {
    server.closeAllConnections();
    process.exit(1);
  }, 10_000).unref();
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
