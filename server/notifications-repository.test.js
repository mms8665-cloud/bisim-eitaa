import test from "node:test";
import assert from "node:assert/strict";
import { listUserNotifications, markUserNotificationRead, NotificationError } from "./notifications-repository.js";

test("notification list is scoped to the authenticated user and only exposes due notices", async () => {
  const calls = [];
  const pool = { async query(sql, params) {
    calls.push({ sql: sql.replace(/\\s+/g, " ").trim(), params });
    return { rows: [{ id: "n1", kind: "group_expiry_reminder", group_id: "g1",
      title: "یادآوری", body: "سه روز مانده", created_at: "2026-12-27T00:00:00Z", read_at: null }] };
  }};
  const result = await listUserNotifications(pool, { id: " owner-1 " });
  assert.match(calls[0].sql, /recipient_eitaa_user_id = \$1/);
  assert.match(calls[0].sql, /available_at <= NOW\(\)/);
  assert.deepEqual(calls[0].params, ["owner-1", 50]);
  assert.equal(result[0].groupId, "g1");
  assert.equal(result[0].readAt, null);
});

test("mark-read cannot update another user's notification", async () => {
  const calls = [];
  const pool = { async query(sql, params) {
    calls.push({ sql: sql.replace(/\\s+/g, " ").trim(), params });
    return { rows: [] };
  }};
  const result = await markUserNotificationRead(pool, { id: "owner-1" },
    "123e4567-e89b-42d3-a456-426614174000");
  assert.equal(result, null);
  assert.match(calls[0].sql, /recipient_eitaa_user_id = \$2/);
  assert.deepEqual(calls[0].params, ["123e4567-e89b-42d3-a456-426614174000", "owner-1"]);
});

test("notification repository rejects invalid users and IDs before querying", async () => {
  let queried = false;
  const pool = { async query() { queried = true; return { rows: [] }; } };
  await assert.rejects(listUserNotifications(pool, null), error =>
    error instanceof NotificationError && error.code === "invalid_authenticated_user");
  await assert.rejects(markUserNotificationRead(pool, { id: "owner-1" }, "not-a-uuid"), error =>
    error instanceof NotificationError && error.code === "invalid_notification_id");
  assert.equal(queried, false);
});
