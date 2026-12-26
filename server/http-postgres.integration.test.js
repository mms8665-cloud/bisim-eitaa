import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { createDatabasePool } from "./database.js";
import { runMigrations } from "./migrations-runner.js";

const enabled = Boolean(process.env.DATABASE_URL);
const serverDirectory = fileURLToPath(new URL("./", import.meta.url));
const appToken = "test-only-eitaa-http-integration-token";

function createTestEitaaUserId() {
  return String(crypto.randomBytes(6).readUIntBE(0, 6) + 1);
}

function createSignedInitData(user, startParam = null) {
  const fields = new URLSearchParams({
    auth_date: String(Math.floor(Date.now() / 1000)),
    user: JSON.stringify(user),
    query_id: "http-integration-query"
  });
  if (startParam !== null) fields.set("start_param", startParam);
  const pairs = [...fields.entries()]
    .sort(([keyA], [keyB]) => keyA < keyB ? -1 : keyA > keyB ? 1 : 0)
    .map(([key, value]) => `${key}=${value}`);
  const secretKey = crypto.createHmac("sha256", "WebAppData").update(appToken).digest();
  const hash = crypto.createHmac("sha256", secretKey).update(pairs.join("\n")).digest("hex");
  fields.set("hash", hash);
  return fields.toString();
}


function sendRawHttpRequest({ port, path, headers, body }) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: "127.0.0.1", port });
    let response = "";
    socket.setEncoding("utf8");
    socket.once("connect", () => {
      const headerLines = [];
      for (let index = 0; index < headers.length; index += 2) {
        headerLines.push(`${headers[index]}: ${headers[index + 1]}`);
      }
      socket.write([
        `POST ${path} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        ...headerLines,
        `Content-Length: ${Buffer.byteLength(body)}`,
        "Connection: close",
        "",
        body
      ].join("\r\n"));
    });
    socket.on("data", (chunk) => { response += chunk; });
    socket.once("error", reject);
    socket.once("end", () => {
      const match = response.match(/^HTTP\/1\.\d (\d{3})/);
      if (!match) {
        reject(new Error("HTTP integration server returned an invalid raw response"));
        return;
      }
      const separator = response.indexOf("\r\n\r\n");
      const responseHeaders = separator >= 0 ? response.slice(0, separator) : "";
      let responseBody = separator >= 0 ? response.slice(separator + 4) : "";
      if (/^transfer-encoding:\s*chunked\s*$/im.test(responseHeaders)) {
        let offset = 0;
        let decodedBody = "";
        while (true) {
          const lineEnd = responseBody.indexOf("\r\n", offset);
          if (lineEnd < 0) {
            reject(new Error("HTTP integration server returned an invalid chunked response"));
            return;
          }
          const sizeText = responseBody.slice(offset, lineEnd).split(";", 1)[0].trim();
          if (!/^[0-9a-f]+$/i.test(sizeText)) {
            reject(new Error("HTTP integration server returned an invalid chunk size"));
            return;
          }
          const chunkSize = Number.parseInt(sizeText, 16);
          offset = lineEnd + 2;
          if (chunkSize === 0) break;
          if (offset + chunkSize + 2 > responseBody.length ||
              responseBody.slice(offset + chunkSize, offset + chunkSize + 2) !== "\r\n") {
            reject(new Error("HTTP integration server returned a truncated chunk"));
            return;
          }
          decodedBody += responseBody.slice(offset, offset + chunkSize);
          offset += chunkSize + 2;
        }
        responseBody = decodedBody;
      }
      resolve({
        status: Number(match[1]),
        body: responseBody
      });
    });
  });
}

async function getFreePort() {
  const probe = net.createServer();
  await new Promise((resolve, reject) => {
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", resolve);
  });
  const { port } = probe.address();
  await new Promise((resolve, reject) => {
    probe.close((error) => error ? reject(error) : resolve());
  });
  return port;
}

test("PostgreSQL HTTP integration: Eitaa login, sessions, and group lifecycle", {
  skip: !enabled
}, async (t) => {
  const databaseUrl = process.env.DATABASE_URL;
  const pool = await createDatabasePool({ databaseUrl, sslMode: "disable" });
  const userId = createTestEitaaUserId();
  const user = { id: userId, first_name: "HTTP Integration", username: "http_test" };
  let child;
  let groupId;
  let sessionToken;
  let baseUrl;

  try {
    await runMigrations(pool);
    const port = await getFreePort();
    baseUrl = `http://127.0.0.1:${port}`;
    child = spawn(process.execPath, ["server.js"], {
      cwd: serverDirectory,
      env: {
        ...process.env,
        PORT: String(port),
        EITAA_APP_TOKEN: appToken,
        DATABASE_URL: databaseUrl,
        DATABASE_SSL: "disable",
        ALLOWED_ORIGINS: "https://mms8665-cloud.github.io"
      },
      stdio: "ignore"
    });

    let ready = false;
    for (let attempt = 0; attempt < 60; attempt += 1) {
      if (child.exitCode !== null) throw new Error("HTTP integration server exited before becoming ready");
      try {
        const response = await fetch(`${baseUrl}/health/ready`);
        if (response.status === 200) {
          ready = true;
          break;
        }
      } catch {}
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal(ready, true, "HTTP integration server should become database-ready");

    await t.test("missing and untrusted Origin are rejected before any session is created", async () => {
      const before = await pool.query(
        "SELECT COUNT(*)::int AS count FROM user_sessions WHERE eitaa_user_id = $1",
        [userId]
      );

      const missingOrigin = await fetch(`${baseUrl}/api/v1/auth/eitaa`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ initData: createSignedInitData(user) })
      });
      assert.equal(missingOrigin.status, 400);
      assert.deepEqual(await missingOrigin.json(), {
        ok: false, error: "origin_header_invalid"
      });

      const untrustedOrigin = await fetch(`${baseUrl}/api/v1/auth/eitaa`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://evil.example"
        },
        body: JSON.stringify({ initData: createSignedInitData(user) })
      });
      assert.equal(untrustedOrigin.status, 403);
      assert.deepEqual(await untrustedOrigin.json(), {
        ok: false, error: "origin_not_allowed"
      });

      const duplicateOrigin = await sendRawHttpRequest({
        port: Number(new URL(baseUrl).port),
        path: "/api/v1/auth/eitaa",
        headers: [
          "Content-Type", "application/json",
          "Origin", "https://mms8665-cloud.github.io",
          "Origin", "https://mms8665-cloud.github.io"
        ],
        body: JSON.stringify({ initData: createSignedInitData(user) })
      });
      assert.equal(duplicateOrigin.status, 400);
      assert.deepEqual(JSON.parse(duplicateOrigin.body), {
        ok: false, error: "origin_header_invalid"
      });

      const after = await pool.query(
        "SELECT COUNT(*)::int AS count FROM user_sessions WHERE eitaa_user_id = $1",
        [userId]
      );
      assert.equal(after.rows[0].count, before.rows[0].count,
        "rejected bootstrap requests must not create database sessions");
    });

    await t.test("invalid Eitaa signature is rejected without creating a session", async () => {
      const before = await pool.query(
        "SELECT COUNT(*)::int AS count FROM user_sessions WHERE eitaa_user_id = $1",
        [userId]
      );

      const tampered = new URLSearchParams(createSignedInitData(user));
      tampered.set("hash", "0".repeat(64));
      const response = await fetch(`${baseUrl}/api/v1/auth/eitaa`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://mms8665-cloud.github.io"
        },
        body: JSON.stringify({ initData: tampered.toString() })
      });
      assert.equal(response.status, 401);
      assert.deepEqual(await response.json(), {
        ok: false, error: "invalid_signature"
      });

      const after = await pool.query(
        "SELECT COUNT(*)::int AS count FROM user_sessions WHERE eitaa_user_id = $1",
        [userId]
      );
      assert.equal(after.rows[0].count, before.rows[0].count,
        "invalid Eitaa signatures must not create database sessions");
    });

    await t.test("valid signed Eitaa initData creates a session and forwards a verified invitation start parameter", async () => {
      const inviteStartParam = "I".repeat(43);
      const response = await fetch(`${baseUrl}/api/v1/auth/eitaa`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: "https://mms8665-cloud.github.io" },
        body: JSON.stringify({ initData: createSignedInitData(user, inviteStartParam) })
      });
      assert.equal(response.status, 200);
      const body = await response.json();
      assert.equal(body.ok, true);
      assert.equal(body.authenticated, true);
      assert.equal(body.startParam, inviteStartParam,
        "only the signed invitation start parameter should be forwarded to the client");
      assert.equal(body.isNewUser, true, "the first account login should be identified exactly once");
      assert.deepEqual(body.user, {
        id: userId,
        firstName: user.first_name,
        username: user.username
      });
      assert.match(body.session.token, /^[A-Za-z0-9_-]{43}$/);
      assert.equal(body.session.expiresIn, 7 * 24 * 60 * 60);
      sessionToken = body.session.token;

      const repeatLogin = await fetch(`${baseUrl}/api/v1/auth/eitaa`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: "https://mms8665-cloud.github.io" },
        body: JSON.stringify({ initData: createSignedInitData(user) })
      });
      assert.equal(repeatLogin.status, 200);
      const repeatLoginBody = await repeatLogin.json();
      assert.equal(repeatLoginBody.isNewUser, false, "existing accounts must not receive the first-login welcome again");

      const tokenHash = crypto.createHash("sha256").update(sessionToken).digest("hex");
      const stored = await pool.query(
        "SELECT token_hash FROM user_sessions WHERE token_hash = $1",
        [tokenHash]
      );
      assert.equal(stored.rowCount, 1);
      assert.notEqual(stored.rows[0].token_hash, sessionToken);
    });

    await t.test("session profile returns only the authenticated account", async () => {
      const response = await fetch(`${baseUrl}/api/v1/me`, {
        headers: { Authorization: `Bearer ${sessionToken}` }
      });
      assert.equal(response.status, 200);
      const body = await response.json();
      assert.equal(body.ok, true);
      assert.equal(body.user.id, userId);
      assert.equal(body.user.firstName, user.first_name);
      assert.deepEqual(Object.keys(body.user).sort(),
        ["expiresAt", "firstName", "id", "username"]);
      assert.equal(typeof body.user.expiresAt, "string");
      assert.ok(Number.isFinite(Date.parse(body.user.expiresAt)));
      assert.equal(JSON.stringify(body).includes(sessionToken), false);
    });

    await t.test("group creation, lookup, and active roster work through HTTP", async () => {
      const forgedCapacity = await fetch(`${baseUrl}/api/v1/groups`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${sessionToken}`
        },
        body: JSON.stringify({
          name: "Forged paid group",
          category: "factory",
          visibility: "public",
          maxMembers: 50,
          plan: "subscription_3_month"
        })
      });
      assert.equal(forgedCapacity.status, 400);
      assert.deepEqual(await forgedCapacity.json(), {
        ok: false,
        error: "invalid_group_data"
      });

      const response = await fetch(`${baseUrl}/api/v1/groups`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${sessionToken}`
        },
        body: JSON.stringify({
          name: "HTTP integration group",
          category: "factory",
          visibility: "public"
        })
      });
      assert.equal(response.status, 201);
      const body = await response.json();
      assert.equal(body.ok, true);
      assert.equal(body.group.name, "HTTP integration group");
      assert.equal(body.group.createdBy, userId);
      assert.equal(body.group.ownerId, userId);
      assert.equal(body.group.maxMembers, 20,
        "the public API must assign the free-group limit regardless of client-supplied paid capacity");
      const storedCapacity = await pool.query(
        "SELECT max_members FROM groups WHERE id = $1",
        [body.group.id]
      );
      assert.equal(storedCapacity.rows[0]?.max_members, 20);
      groupId = body.group.id;

      const mine = await fetch(`${baseUrl}/api/v1/groups/mine`, {
        headers: { Authorization: `Bearer ${sessionToken}` }
      });
      assert.equal(mine.status, 200);
      const mineBody = await mine.json();
      assert.equal(mineBody.group.id, groupId);

      const discovery = await fetch(`${baseUrl}/api/v1/groups/discover?q=integration`);
      assert.equal(discovery.status, 200);
      const discoveryBody = await discovery.json();
      assert.equal(discoveryBody.ok, true);
      assert.deepEqual(discoveryBody.groups, [{
        id: groupId,
        name: "HTTP integration group",
        category: "factory",
        activeMembers: 1,
        maxMembers: 20,
        createdAt: discoveryBody.groups[0].createdAt
      }]);
      assert.equal(Object.hasOwn(discoveryBody.groups[0], "createdBy"), false);
      assert.equal(Object.hasOwn(discoveryBody.groups[0], "ownerId"), false);

      const roster = await fetch(`${baseUrl}/api/v1/groups/${groupId}/members`, {
        headers: { Authorization: `Bearer ${sessionToken}` }
      });
      assert.equal(roster.status, 200);
      const rosterBody = await roster.json();
      assert.equal(rosterBody.roster.activeMembers, 1);
      assert.equal(rosterBody.roster.members[0].eitaaUserId, userId);
      assert.equal(rosterBody.roster.members[0].role, "owner");
    });

    await t.test("member removal endpoint requires a session and removes an active member", async () => {
      const memberId = createTestEitaaUserId();
      const member = { id: memberId, first_name: "HTTP Removal Target" };
      let memberToken;

      try {
        const login = await fetch(`${baseUrl}/api/v1/auth/eitaa`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Origin: "https://mms8665-cloud.github.io" },
          body: JSON.stringify({ initData: createSignedInitData(member) })
        });
        assert.equal(login.status, 200);
        memberToken = (await login.json()).session.token;

        await pool.query(
          "INSERT INTO group_memberships (group_id, eitaa_user_id, role, status) VALUES ($1, $2, 'member', 'active')",
          [groupId, memberId]
        );

        const endpoint = `${baseUrl}/api/v1/groups/${groupId}/members/${encodeURIComponent(memberId)}/action`;
        const missingAuth = await fetch(endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "remove" })
        });
        assert.equal(missingAuth.status, 401);
        assert.deepEqual(await missingAuth.json(), {
          ok: false,
          error: "session_required"
        });

        const removed = await fetch(endpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${sessionToken}`
          },
          body: JSON.stringify({ action: "remove" })
        });
        assert.equal(removed.status, 200);
        const removedBody = await removed.json();
        assert.equal(removedBody.ok, true);
        assert.deepEqual(removedBody.result, {
          groupId,
          targetEitaaUserId: memberId,
          action: "remove",
          completed: true
        });

        const roster = await fetch(`${baseUrl}/api/v1/groups/${groupId}/members`, {
          headers: { Authorization: `Bearer ${sessionToken}` }
        });
        assert.equal(roster.status, 200);
        const rosterBody = await roster.json();
        assert.equal(rosterBody.roster.activeMembers, 1);
        assert.equal(rosterBody.roster.members.some(item => item.eitaaUserId === memberId), false);

        const removedRoster = await fetch(`${baseUrl}/api/v1/groups/${groupId}/removed-members`, {
          headers: { Authorization: `Bearer ${sessionToken}` }
        });
        assert.equal(removedRoster.status, 200);
        const removedRosterBody = await removedRoster.json();
        assert.ok(removedRosterBody.members.some(item => item.eitaaUserId === memberId));
      } finally {
        await pool.query("DELETE FROM group_memberships WHERE eitaa_user_id = $1", [memberId]);
        await pool.query("DELETE FROM user_sessions WHERE eitaa_user_id = $1", [memberId]);
        await pool.query("DELETE FROM users WHERE eitaa_user_id = $1", [memberId]);
      }
    });

    await t.test("membership requests enforce HTTP authentication, permissions, and approval", async () => {
      const applicantId = createTestEitaaUserId();
      const applicant = {
        id: applicantId,
        first_name: "HTTP Applicant",
        username: "http_applicant"
      };

      const endpoint = `${baseUrl}/api/v1/groups/${groupId}/requests`;
      const missingAuth = await fetch(endpoint, { method: "POST" });
      assert.equal(missingAuth.status, 401);
      assert.deepEqual(await missingAuth.json(), {
        ok: false,
        error: "session_required"
      });

      const invalidAuth = await fetch(endpoint, {
        method: "POST",
        headers: { Authorization: `Bearer ${"A".repeat(43)}` }
      });
      assert.equal(invalidAuth.status, 401);
      assert.deepEqual(await invalidAuth.json(), {
        ok: false,
        error: "session_invalid_or_expired"
      });

      const invalidGroup = await fetch(`${baseUrl}/api/v1/groups/not-a-uuid/requests`, {
        method: "POST",
        headers: { Authorization: `Bearer ${sessionToken}` }
      });
      assert.equal(invalidGroup.status, 400);
      assert.deepEqual(await invalidGroup.json(), {
        ok: false,
        error: "invalid_group_id"
      });

      const login = await fetch(`${baseUrl}/api/v1/auth/eitaa`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: "https://mms8665-cloud.github.io" },
        body: JSON.stringify({ initData: createSignedInitData(applicant) })
      });
      assert.equal(login.status, 200);
      const loginBody = await login.json();
      const applicantToken = loginBody.session.token;

      try {
        const created = await fetch(endpoint, {
          method: "POST",
          headers: { Authorization: `Bearer ${applicantToken}` }
        });
        assert.equal(created.status, 201);
        const createdBody = await created.json();
        assert.equal(createdBody.ok, true);
        assert.equal(createdBody.request.status, "pending");
        const requestId = createdBody.request.id;

        const duplicate = await fetch(endpoint, {
          method: "POST",
          headers: { Authorization: `Bearer ${applicantToken}` }
        });
        assert.equal(duplicate.status, 200);
        const duplicateBody = await duplicate.json();
        assert.equal(duplicateBody.request.id, requestId);
        assert.equal(duplicateBody.request.alreadyPending, true);

        const applicantList = await fetch(endpoint, {
          headers: { Authorization: `Bearer ${applicantToken}` }
        });
        assert.equal(applicantList.status, 403);
        assert.deepEqual(await applicantList.json(), {
          ok: false,
          error: "request_permission_denied"
        });

        const ownerList = await fetch(endpoint, {
          headers: { Authorization: `Bearer ${sessionToken}` }
        });
        assert.equal(ownerList.status, 200);
        const ownerListBody = await ownerList.json();
        assert.equal(ownerListBody.ok, true);
        assert.equal(ownerListBody.requests.length, 1);
        assert.equal(ownerListBody.requests[0].id, requestId);
        assert.equal(ownerListBody.requests[0].eitaaUserId, applicantId);

        const forbiddenDecision = await fetch(
          `${baseUrl}/api/v1/groups/${groupId}/requests/${requestId}/decision`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${applicantToken}`
            },
            body: JSON.stringify({ decision: "approve" })
          }
        );
        assert.equal(forbiddenDecision.status, 403);
        assert.deepEqual(await forbiddenDecision.json(), {
          ok: false,
          error: "request_permission_denied"
        });

        const approved = await fetch(
          `${baseUrl}/api/v1/groups/${groupId}/requests/${requestId}/decision`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${sessionToken}`
            },
            body: JSON.stringify({ decision: "approve" })
          }
        );
        assert.equal(approved.status, 200);
        const approvedBody = await approved.json();
        assert.equal(approvedBody.ok, true);
        assert.equal(approvedBody.request.status, "approved");
        assert.equal(approvedBody.request.memberAdded, true);

        const roster = await fetch(`${baseUrl}/api/v1/groups/${groupId}/members`, {
          headers: { Authorization: `Bearer ${sessionToken}` }
        });
        assert.equal(roster.status, 200);
        const rosterBody = await roster.json();
        assert.equal(rosterBody.roster.activeMembers, 2);
        assert.ok(rosterBody.roster.members.some(
          (member) => member.eitaaUserId === applicantId && member.role === "member"
        ));
      } finally {
        await pool.query("DELETE FROM group_membership_requests WHERE eitaa_user_id = $1", [applicantId]);
        await pool.query("DELETE FROM group_memberships WHERE eitaa_user_id = $1", [applicantId]);
        await pool.query("DELETE FROM user_sessions WHERE eitaa_user_id = $1", [applicantId]);
        await pool.query("DELETE FROM users WHERE eitaa_user_id = $1", [applicantId]);
      }
    });

    await t.test("private groups reject requests and full groups reject approval over HTTP", async () => {
      const privateOwnerId = createTestEitaaUserId();
      const capacityApplicantId = createTestEitaaUserId();
      let privateGroupId;
      const capacityFillerIds = [];
      const privateOwner = {
        id: privateOwnerId,
        first_name: "Private Owner",
        username: "private_owner"
      };
      const capacityApplicant = {
        id: capacityApplicantId,
        first_name: "Capacity Applicant",
        username: "capacity_applicant"
      };

      try {
        const privateLogin = await fetch(`${baseUrl}/api/v1/auth/eitaa`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Origin: "https://mms8665-cloud.github.io" },
          body: JSON.stringify({ initData: createSignedInitData(privateOwner) })
        });
        assert.equal(privateLogin.status, 200);
        const privateOwnerToken = (await privateLogin.json()).session.token;

        const privateGroupResponse = await fetch(`${baseUrl}/api/v1/groups`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${privateOwnerToken}`
          },
          body: JSON.stringify({
            name: "HTTP private group",
            category: "factory",
            visibility: "private"
          })
        });
        assert.equal(privateGroupResponse.status, 201);
        privateGroupId = (await privateGroupResponse.json()).group.id;

        const capacityLogin = await fetch(`${baseUrl}/api/v1/auth/eitaa`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Origin: "https://mms8665-cloud.github.io" },
          body: JSON.stringify({ initData: createSignedInitData(capacityApplicant) })
        });
        assert.equal(capacityLogin.status, 200);
        const capacityApplicantToken = (await capacityLogin.json()).session.token;

        const privateRequest = await fetch(
          `${baseUrl}/api/v1/groups/${privateGroupId}/requests`,
          { method: "POST", headers: { Authorization: `Bearer ${capacityApplicantToken}` } }
        );
        assert.equal(privateRequest.status, 409);
        assert.deepEqual(await privateRequest.json(), {
          ok: false,
          error: "group_not_open_for_requests"
        });

        const capacityRequest = await fetch(
          `${baseUrl}/api/v1/groups/${groupId}/requests`,
          { method: "POST", headers: { Authorization: `Bearer ${capacityApplicantToken}` } }
        );
        assert.equal(capacityRequest.status, 201);
        const capacityRequestId = (await capacityRequest.json()).request.id;

        const activeMemberCount = await pool.query(
          "SELECT COUNT(*)::int AS count FROM group_memberships WHERE group_id = $1 AND status = 'active'",
          [groupId]
        );
        const additionalMembersNeeded = 20 - activeMemberCount.rows[0].count;
        assert.ok(additionalMembersNeeded > 0, "test group should have room for the pending approval");

        for (let index = 0; index < additionalMembersNeeded; index += 1) {
          capacityFillerIds.push(createTestEitaaUserId());
        }
        await pool.query(
          "INSERT INTO users (eitaa_user_id, first_name) SELECT value, 'Capacity filler' FROM unnest($1::text[]) AS value",
          [capacityFillerIds]
        );
        await pool.query(
          "INSERT INTO group_memberships (group_id, eitaa_user_id, role, status) SELECT $1, value, 'member', 'active' FROM unnest($2::text[]) AS value",
          [groupId, capacityFillerIds]
        );

        const fullApproval = await fetch(
          `${baseUrl}/api/v1/groups/${groupId}/requests/${capacityRequestId}/decision`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${sessionToken}`
            },
            body: JSON.stringify({ decision: "approve" })
          }
        );
        assert.equal(fullApproval.status, 409);
        assert.deepEqual(await fullApproval.json(), {
          ok: false,
          error: "group_full"
        });

        const stillPending = await pool.query(
          "SELECT status FROM group_membership_requests WHERE id = $1",
          [capacityRequestId]
        );
        assert.equal(stillPending.rows[0]?.status, "pending");
      } finally {
        if (capacityFillerIds.length > 0) {
          await pool.query(
            "DELETE FROM group_memberships WHERE group_id = $1 AND eitaa_user_id = ANY($2::text[])",
            [groupId, capacityFillerIds]
          );
          await pool.query("DELETE FROM users WHERE eitaa_user_id = ANY($1::text[])", [capacityFillerIds]);
        }
        if (privateGroupId) {
          await pool.query("DELETE FROM groups WHERE id = $1", [privateGroupId]);
        }
        await pool.query("DELETE FROM group_membership_requests WHERE eitaa_user_id = $1", [capacityApplicantId]);
        await pool.query("DELETE FROM group_memberships WHERE eitaa_user_id = $1", [capacityApplicantId]);
        await pool.query("DELETE FROM user_sessions WHERE eitaa_user_id = $1", [capacityApplicantId]);
        await pool.query("DELETE FROM user_sessions WHERE eitaa_user_id = $1", [privateOwnerId]);
        await pool.query("DELETE FROM users WHERE eitaa_user_id IN ($1, $2)", [capacityApplicantId, privateOwnerId]);
      }
    });

    await t.test("invitation routes enforce account binding, single use, and permissions", async () => {
      const inviteeId = createTestEitaaUserId();
      const otherId = createTestEitaaUserId();
      let inviteToken;
      let raceInviteeId;

      const loginAccount = async (id, firstName) => {
        const response = await fetch(`${baseUrl}/api/v1/auth/eitaa`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Origin: "https://mms8665-cloud.github.io" },
          body: JSON.stringify({
            initData: createSignedInitData({ id, first_name: firstName })
          })
        });
        assert.equal(response.status, 200);
        return (await response.json()).session.token;
      };

      try {
        const createEndpoint = `${baseUrl}/api/v1/groups/${groupId}/invites`;
        const missingAuth = await fetch(createEndpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ invitedEitaaUserId: inviteeId })
        });
        assert.equal(missingAuth.status, 401);

        const otherToken = await loginAccount(otherId, "Other Account");
        const forbiddenCreate = await fetch(createEndpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${otherToken}`
          },
          body: JSON.stringify({ invitedEitaaUserId: inviteeId })
        });
        assert.equal(forbiddenCreate.status, 403);
        assert.deepEqual(await forbiddenCreate.json(), {
          ok: false,
          error: "invite_permission_denied"
        });

        const created = await fetch(createEndpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${sessionToken}`
          },
          body: JSON.stringify({ invitedEitaaUserId: inviteeId })
        });
        assert.equal(created.status, 201);
        const createdBody = await created.json();
        assert.equal(createdBody.ok, true);
        assert.equal(createdBody.invitation.invitedEitaaUserId, inviteeId);
        inviteToken = createdBody.invitation.token;
        assert.match(inviteToken, /^[A-Za-z0-9_-]{43}$/);

        const acceptEndpoint = `${baseUrl}/api/v1/invites/accept`;
        const wrongAccount = await fetch(acceptEndpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${otherToken}`
          },
          body: JSON.stringify({ token: inviteToken })
        });
        assert.equal(wrongAccount.status, 403);
        assert.deepEqual(await wrongAccount.json(), {
          ok: false,
          error: "invite_wrong_account"
        });

        const malformedToken = await fetch(acceptEndpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${otherToken}`
          },
          body: JSON.stringify({ token: "short" })
        });
        assert.equal(malformedToken.status, 400);
        assert.deepEqual(await malformedToken.json(), {
          ok: false,
          error: "invalid_invite_token"
        });

        const unknownToken = await fetch(acceptEndpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${otherToken}`
          },
          body: JSON.stringify({ token: "B".repeat(43) })
        });
        assert.equal(unknownToken.status, 404);
        assert.deepEqual(await unknownToken.json(), {
          ok: false,
          error: "invite_not_found"
        });

        const extraFields = await fetch(acceptEndpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${otherToken}`
          },
          body: JSON.stringify({ token: "B".repeat(43), invitedEitaaUserId: inviteeId })
        });
        assert.equal(extraFields.status, 400);
        assert.deepEqual(await extraFields.json(), {
          ok: false,
          error: "invalid_invite_data"
        });

        const inviteeToken = await loginAccount(inviteeId, "Invited Account");
        const accepted = await fetch(acceptEndpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${inviteeToken}`
          },
          body: JSON.stringify({ token: inviteToken })
        });
        assert.equal(accepted.status, 200);
        const acceptedBody = await accepted.json();
        assert.equal(acceptedBody.ok, true);
        assert.equal(acceptedBody.membership.joined, true);
        assert.equal(acceptedBody.membership.groupId, groupId);

        const tokenHash = crypto.createHash("sha256").update(inviteToken).digest("hex");
        const storedInvite = await pool.query(
          `SELECT token_hash, invited_eitaa_user_id, used_at
           FROM group_invites
           WHERE token_hash = $1`,
          [tokenHash]
        );
        assert.equal(storedInvite.rowCount, 1);
        assert.equal(storedInvite.rows[0].token_hash, tokenHash);
        assert.equal(storedInvite.rows[0].invited_eitaa_user_id, inviteeId);
        assert.ok(storedInvite.rows[0].used_at);
        assert.notEqual(storedInvite.rows[0].token_hash, inviteToken);

        const reused = await fetch(acceptEndpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${inviteeToken}`
          },
          body: JSON.stringify({ token: inviteToken })
        });
        assert.equal(reused.status, 409);
        assert.deepEqual(await reused.json(), {
          ok: false,
          error: "invite_already_used"
        });
        raceInviteeId = createTestEitaaUserId();
        const raceCreated = await fetch(createEndpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${sessionToken}`
          },
          body: JSON.stringify({ invitedEitaaUserId: raceInviteeId })
        });
        assert.equal(raceCreated.status, 201);
        const raceCreatedBody = await raceCreated.json();
        const raceInviteToken = raceCreatedBody.invitation.token;
        const raceInviteeToken = await loginAccount(raceInviteeId, "Race Invitee");

        const concurrentResponses = await Promise.all([1, 2].map(() => fetch(acceptEndpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${raceInviteeToken}`
          },
          body: JSON.stringify({ token: raceInviteToken })
        })));
        assert.deepEqual(
          concurrentResponses.map((response) => response.status).sort((a, b) => a - b),
          [200, 409]
        );
        const concurrentBodies = await Promise.all(concurrentResponses.map((response) => response.json()));
        assert.equal(concurrentBodies.filter((body) => body.ok && body.membership?.joined).length, 1);
        assert.equal(concurrentBodies.filter((body) => body.error === "invite_already_used").length, 1);

        const raceTokenHash = crypto.createHash("sha256").update(raceInviteToken).digest("hex");
        const raceStored = await pool.query(
          "SELECT used_at FROM group_invites WHERE token_hash = $1",
          [raceTokenHash]
        );
        assert.equal(raceStored.rowCount, 1);
        assert.ok(raceStored.rows[0].used_at);
        const raceMembership = await pool.query(
          "SELECT status FROM group_memberships WHERE group_id = $1 AND eitaa_user_id = $2",
          [groupId, raceInviteeId]
        );
        assert.equal(raceMembership.rowCount, 1);
        assert.equal(raceMembership.rows[0].status, "active");
      } finally {
        await pool.query(
          "DELETE FROM group_invites WHERE group_id = $1 AND invited_eitaa_user_id = ANY($2::text[])",
          [groupId, [inviteeId, otherId, raceInviteeId]]
        );
        await pool.query(
          "DELETE FROM group_memberships WHERE group_id = $1 AND eitaa_user_id = ANY($2::text[])",
          [groupId, [inviteeId, otherId, ...(raceInviteeId ? [raceInviteeId] : [])]]
        );
        await pool.query(
          "DELETE FROM user_sessions WHERE eitaa_user_id = ANY($1::text[])",
          [[inviteeId, otherId, ...(raceInviteeId ? [raceInviteeId] : [])]]
        );
        await pool.query(
          "DELETE FROM users WHERE eitaa_user_id = ANY($1::text[])",
          [[inviteeId, otherId, ...(raceInviteeId ? [raceInviteeId] : [])]]
        );
      }
    });

    await t.test("one-group limit and caller-supplied identity fields are enforced", async () => {
      const secondGroup = await fetch(`${baseUrl}/api/v1/groups`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${sessionToken}`
        },
        body: JSON.stringify({
          name: "Second group",
          category: "factory",
          visibility: "private"
        })
      });
      assert.equal(secondGroup.status, 409);
      assert.deepEqual(await secondGroup.json(), {
        ok: false,
        error: "group_creation_limit_reached"
      });

      const forged = await fetch(`${baseUrl}/api/v1/groups`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${sessionToken}`
        },
        body: JSON.stringify({
          name: "Forged group",
          category: "factory",
          visibility: "private",
          ownerId: "another-account"
        })
      });
      assert.equal(forged.status, 400);
      assert.deepEqual(await forged.json(), {
        ok: false,
        error: "invalid_group_data"
      });
    });

    await t.test("logout revokes the session and subsequent profile access is denied", async () => {
      const logout = await fetch(`${baseUrl}/api/v1/auth/logout`, {
        method: "POST",
        headers: { Authorization: `Bearer ${sessionToken}` }
      });
      assert.equal(logout.status, 200);
      assert.deepEqual(await logout.json(), { ok: true, loggedOut: true });

      const profile = await fetch(`${baseUrl}/api/v1/me`, {
        headers: { Authorization: `Bearer ${sessionToken}` }
      });
      assert.equal(profile.status, 401);
      assert.deepEqual(await profile.json(), {
        ok: false,
        error: "session_invalid_or_expired"
      });

      const tokenHash = crypto.createHash("sha256").update(sessionToken).digest("hex");
      const stored = await pool.query(
        "SELECT revoked_at FROM user_sessions WHERE token_hash = $1",
        [tokenHash]
      );
      assert.ok(stored.rows[0]?.revoked_at);
    });
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.kill("SIGTERM");
      await exited;
    }
    if (groupId) {
      await pool.query("DELETE FROM groups WHERE id = $1", [groupId]).catch(() => {});
    }
    await pool.query("DELETE FROM users WHERE eitaa_user_id = $1", [userId]).catch(() => {});
    await pool.end();
  }
});


test("PostgreSQL HTTP integration: account deletion requires explicit confirmation and removes the session", {
  skip: !enabled
}, async () => {
  const databaseUrl = process.env.DATABASE_URL;
  const pool = await createDatabasePool({ databaseUrl, sslMode: "disable" });
  const userId = createTestEitaaUserId();
  const user = { id: userId, first_name: "HTTP Account Deletion", username: "http_delete_test" };
  let child;
  let groupId;
  let sessionToken;
  let baseUrl;

  try {
    await runMigrations(pool);
    const port = await getFreePort();
    baseUrl = `http://127.0.0.1:${port}`;
    child = spawn(process.execPath, ["server.js"], {
      cwd: serverDirectory,
      env: {
        ...process.env,
        PORT: String(port),
        EITAA_APP_TOKEN: appToken,
        DATABASE_URL: databaseUrl,
        DATABASE_SSL: "disable",
        ALLOWED_ORIGINS: "https://mms8665-cloud.github.io"
      },
      stdio: "ignore"
    });

    let ready = false;
    for (let attempt = 0; attempt < 60; attempt += 1) {
      if (child.exitCode !== null) throw new Error("HTTP integration server exited before becoming ready");
      try {
        const response = await fetch(`${baseUrl}/health/ready`);
        if (response.status === 200) { ready = true; break; }
      } catch {}
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.equal(ready, true, "HTTP integration server should become database-ready");

    const login = await fetch(`${baseUrl}/api/v1/auth/eitaa`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "https://mms8665-cloud.github.io" },
      body: JSON.stringify({ initData: createSignedInitData(user) })
    });
    assert.equal(login.status, 200);
    sessionToken = (await login.json()).session.token;

    const createGroup = await fetch(`${baseUrl}/api/v1/groups`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${sessionToken}`
      },
      body: JSON.stringify({
        name: "Group removed with account",
        category: "factory",
        visibility: "private"
      })
    });
    assert.equal(createGroup.status, 201);
    groupId = (await createGroup.json()).group.id;

    const endpoint = `${baseUrl}/api/v1/me/delete`;
    const missingAuth = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ confirm: true })
    });
    assert.equal(missingAuth.status, 401);

    const noConfirmation = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${sessionToken}`
      },
      body: JSON.stringify({ confirm: false })
    });
    assert.equal(noConfirmation.status, 400);
    assert.deepEqual(await noConfirmation.json(), {
      ok: false, error: "account_deletion_confirmation_required"
    });

    const extraFields = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${sessionToken}`
      },
      body: JSON.stringify({ confirm: true, userId: "another-account" })
    });
    assert.equal(extraFields.status, 400);

    const deleted = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${sessionToken}`
      },
      body: JSON.stringify({ confirm: true })
    });
    assert.equal(deleted.status, 200);
    assert.deepEqual(await deleted.json(), {
      ok: true, accountDeleted: true, ownedGroupsDeleted: true
    });

    const userRow = await pool.query("SELECT 1 FROM users WHERE eitaa_user_id = $1", [userId]);
    assert.equal(userRow.rowCount, 0);
    const groupRow = await pool.query("SELECT 1 FROM groups WHERE id = $1", [groupId]);
    assert.equal(groupRow.rowCount, 0);

    const reusedSession = await fetch(`${baseUrl}/api/v1/me`, {
      headers: { Authorization: `Bearer ${sessionToken}` }
    });
    assert.equal(reusedSession.status, 401);
  } finally {
    if (child && child.exitCode === null) child.kill("SIGTERM");
    if (groupId) await pool.query("DELETE FROM groups WHERE id = $1", [groupId]).catch(() => {});
    await pool.query("DELETE FROM users WHERE eitaa_user_id = $1", [userId]).catch(() => {});
    await pool.end();
  }
});
