import assert from "node:assert/strict";
import test from "node:test";
import { deliverWelcomeMessage } from "./welcome-message.js";

function makePool(initialStatus = "pending") {
  let status = initialStatus;
  const pool = {
    async connect() {
      return {
        async query(sql, values = []) {
          if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") {
            return { rowCount: null, rows: [] };
          }
          if (sql.includes("SELECT welcome_message_status")) {
            return {
              rowCount: 1,
              rows: [{ welcome_message_status: status }]
            };
          }
          if (sql.includes("SET welcome_message_status = 'sending'")) {
            status = "sending";
            return { rowCount: 1, rows: [] };
          }
          throw new Error("Unexpected client query");
        },
        release() {}
      };
    },
    async query(_sql, values) {
      status = values[1];
      return { rowCount: 1, rows: [] };
    }
  };
  return { pool, getStatus: () => status };
}

const user = { id: "123456", firstName: "آزمایش" };

test("sends a first-login welcome message and records success exactly once", async () => {
  const state = makePool();
  let calls = 0;
  let request;
  const fetchImpl = async (url, options) => {
    calls += 1;
    request = { url, options };
    return { ok: true, json: async () => ({ ok: true, result: "success" }) };
  };

  const first = await deliverWelcomeMessage(state.pool, {
    user, appToken: "private-test-token", fetchImpl
  });
  assert.deepEqual(first, { ok: true, sent: true });
  assert.equal(state.getStatus(), "sent");
  assert.equal(calls, 1);
  assert.equal(request.url, "https://eitaayar.ir/api/app/sendMessage");
  const body = JSON.parse(request.options.body);
  assert.equal(body.token, "private-test-token");
  assert.equal(body.chat_id, 123456);
  assert.match(body.text, /به بیسیم ایتا خوش آمدید/);
  assert.equal(request.options.method, "POST");

  const second = await deliverWelcomeMessage(state.pool, {
    user, appToken: "private-test-token",
    fetchImpl: async () => { throw new Error("must not send twice"); }
  });
  assert.deepEqual(second, { ok: true, alreadySent: true });
  assert.equal(calls, 1);
});

test("a non-success HTTP response is ambiguous even if its body claims success", async () => {
  const state = makePool();
  let calls = 0;
  const result = await deliverWelcomeMessage(state.pool, {
    user,
    appToken: "private-test-token",
    fetchImpl: async () => {
      calls += 1;
      return {
        ok: false,
        status: 502,
        json: async () => ({ ok: true, result: "success" })
      };
    }
  });

  assert.deepEqual(result, {
    ok: false,
    error: "welcome_message_delivery_unknown"
  });
  assert.equal(state.getStatus(), "unknown");
  assert.equal(calls, 1);
});

test("an explicit Eitaa rejection returns the account to pending for a user retry", async () => {
  const state = makePool();
  const result = await deliverWelcomeMessage(state.pool, {
    user,
    appToken: "private-test-token",
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({ ok: false, error_code: 403, description: "Forbidden" })
    })
  });
  assert.deepEqual(result, { ok: false, error: "welcome_message_rejected" });
  assert.equal(state.getStatus(), "pending");
});

test("a contradictory HTTP failure with a success-shaped body is treated as ambiguous", async () => {
  const state = makePool();
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return {
      ok: false,
      status: 502,
      json: async () => ({ ok: true, result: "success" })
    };
  };

  const first = await deliverWelcomeMessage(state.pool, {
    user, appToken: "private-test-token", fetchImpl
  });
  assert.deepEqual(first, { ok: false, error: "welcome_message_delivery_unknown" });
  assert.equal(state.getStatus(), "unknown");

  const second = await deliverWelcomeMessage(state.pool, {
    user, appToken: "private-test-token", fetchImpl
  });
  assert.deepEqual(second, { ok: false, error: "welcome_message_delivery_unknown" });
  assert.equal(calls, 1);
});

test("an ambiguous network outcome is not retried automatically", async () => {
  const state = makePool();
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    throw new Error("connection lost after request");
  };
  const first = await deliverWelcomeMessage(state.pool, {
    user, appToken: "private-test-token", fetchImpl
  });
  assert.deepEqual(first, { ok: false, error: "welcome_message_delivery_unknown" });
  assert.equal(state.getStatus(), "unknown");

  const second = await deliverWelcomeMessage(state.pool, {
    user, appToken: "private-test-token", fetchImpl
  });
  assert.deepEqual(second, { ok: false, error: "welcome_message_delivery_unknown" });
  assert.equal(calls, 1);
});

test("non-eligible accounts cannot trigger a welcome message", async () => {
  const state = makePool("not_eligible");
  let calls = 0;
  const result = await deliverWelcomeMessage(state.pool, {
    user,
    appToken: "private-test-token",
    fetchImpl: async () => { calls += 1; }
  });
  assert.deepEqual(result, { ok: false, error: "welcome_message_not_eligible" });
  assert.equal(calls, 0);
});
