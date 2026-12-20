import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { validateEitaaInitData } from "./auth.js";

const APP_TOKEN = "test-only-eitaa-app-token";
const NOW_MS = 1_700_000_000_000;
const NOW_SECONDS = Math.floor(NOW_MS / 1000);

function signedInitData(overrides = {}) {
  const fields = new URLSearchParams({
    auth_date: String(NOW_SECONDS),
    user: JSON.stringify({ id: 123456, first_name: "Test", username: "test_user" }),
    query_id: "unit-test-query",
    ...overrides
  });

  const dataCheckString = [...fields.entries()]
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, value]) => `${key}=${value}`)
    .join("\n");

  const secretKey = crypto.createHmac("sha256", "WebAppData")
    .update(APP_TOKEN)
    .digest();
  const hash = crypto.createHmac("sha256", secretKey)
    .update(dataCheckString)
    .digest("hex");

  fields.set("hash", hash);
  return fields.toString();
}

test("accepts valid signed initData and normalizes the Eitaa user ID", () => {
  const result = validateEitaaInitData(signedInitData(), APP_TOKEN, NOW_MS);

  assert.equal(result.valid, true);
  assert.deepEqual(result.user, {
    id: "123456",
    firstName: "Test",
    username: "test_user"
  });
  assert.equal(result.authDate, NOW_SECONDS);
});

test("rejects initData that exceeds the maximum length", () => {
  const result = validateEitaaInitData("x".repeat(12_001), APP_TOKEN, NOW_MS);
  assert.deepEqual(result, { valid: false, error: "invalid_init_data" });
});

test("rejects authentication when the app token is not configured", () => {
  const result = validateEitaaInitData(signedInitData(), "", NOW_MS);
  assert.deepEqual(result, { valid: false, error: "auth_not_configured" });
});

test("rejects initData with a missing hash", () => {
  const fields = new URLSearchParams(signedInitData());
  fields.delete("hash");

  const result = validateEitaaInitData(fields.toString(), APP_TOKEN, NOW_MS);
  assert.deepEqual(result, { valid: false, error: "required_fields_missing" });
});

test("rejects duplicate initData parameters", () => {
  const result = validateEitaaInitData(
    signedInitData() + "&auth_date=" + NOW_SECONDS,
    APP_TOKEN,
    NOW_MS
  );
  assert.deepEqual(result, { valid: false, error: "duplicate_parameter" });
});

test("rejects initData with an invalid signature", () => {
  const fields = new URLSearchParams(signedInitData());
  fields.set("hash", "0".repeat(64));

  const result = validateEitaaInitData(fields.toString(), APP_TOKEN, NOW_MS);
  assert.deepEqual(result, { valid: false, error: "invalid_signature" });
});

test("rejects an authentication date that is too old", () => {
  const result = validateEitaaInitData(
    signedInitData({ auth_date: String(NOW_SECONDS - 3_601) }),
    APP_TOKEN,
    NOW_MS
  );
  assert.deepEqual(result, { valid: false, error: "init_data_expired" });
});

test("rejects an authentication date beyond the future clock tolerance", () => {
  const result = validateEitaaInitData(
    signedInitData({ auth_date: String(NOW_SECONDS + 61) }),
    APP_TOKEN,
    NOW_MS
  );
  assert.deepEqual(result, { valid: false, error: "auth_date_in_future" });
});

test("rejects malformed JSON in the signed user field", () => {
  const result = validateEitaaInitData(
    signedInitData({ user: "not-json" }),
    APP_TOKEN,
    NOW_MS
  );
  assert.deepEqual(result, { valid: false, error: "invalid_user_data" });
});

test("rejects an array instead of a user object", () => {
  const result = validateEitaaInitData(
    signedInitData({ user: JSON.stringify([{ id: 123456 }]) }),
    APP_TOKEN,
    NOW_MS
  );
  assert.deepEqual(result, { valid: false, error: "invalid_user_data" });
});

test("rejects a user ID that is not a string or safe integer", () => {
  const result = validateEitaaInitData(
    signedInitData({ user: JSON.stringify({ id: true }) }),
    APP_TOKEN,
    NOW_MS
  );
  assert.deepEqual(result, { valid: false, error: "invalid_user_data" });
});


test("returns a start parameter only after validating the signed initData", () => {
  const token = "A".repeat(43);
  const result = validateEitaaInitData(
    signedInitData({ start_param: token }),
    APP_TOKEN,
    NOW_MS
  );

  assert.equal(result.valid, true);
  assert.equal(result.startParam, token);
});

test("ignores a start parameter that is not an invitation token", () => {
  const result = validateEitaaInitData(
    signedInitData({ start_param: "not-a-valid-invite-token" }),
    APP_TOKEN,
    NOW_MS
  );

  assert.equal(result.valid, true);
  assert.equal(result.startParam, null);
});

test("rejects a start parameter changed after Eitaa signed the initData", () => {
  const fields = new URLSearchParams(
    signedInitData({ start_param: "A".repeat(43) })
  );
  fields.set("start_param", "B".repeat(43));

  const result = validateEitaaInitData(fields.toString(), APP_TOKEN, NOW_MS);
  assert.deepEqual(result, { valid: false, error: "invalid_signature" });
});

test("rejects an empty or oversized Eitaa user ID", () => {
  for (const id of ["", "x".repeat(129)]) {
    const result = validateEitaaInitData(
      signedInitData({ user: JSON.stringify({ id }) }),
      APP_TOKEN,
      NOW_MS
    );
    assert.deepEqual(result, { valid: false, error: "invalid_user_data" });
  }
});

test("rejects Eitaa profile fields longer than the database limits", () => {
  const cases = [
    { id: 123456, first_name: "x".repeat(129) },
    { id: 123456, username: "x".repeat(65) }
  ];
  for (const user of cases) {
    const result = validateEitaaInitData(
      signedInitData({ user: JSON.stringify(user) }),
      APP_TOKEN,
      NOW_MS
    );
    assert.deepEqual(result, { valid: false, error: "invalid_user_data" });
  }
});

test("accepts a documented 52-bit Eitaa user ID supplied as a decimal string", () => {
  const result = validateEitaaInitData(
    signedInitData({ user: JSON.stringify({ id: "4503599627370495" }) }),
    APP_TOKEN,
    NOW_MS
  );
  assert.equal(result.valid, true);
  assert.equal(result.user.id, "4503599627370495");
});

test("rejects Eitaa user IDs outside the documented positive 52-bit integer range", () => {
  const invalidIds = [0, -1, 1.5, "0", "-1", "1.5", "4503599627370496", "x"];
  for (const id of invalidIds) {
    const result = validateEitaaInitData(
      signedInitData({ user: JSON.stringify({ id }) }),
      APP_TOKEN,
      NOW_MS
    );
    assert.deepEqual(result, { valid: false, error: "invalid_user_data" });
  }
});
