import crypto from "node:crypto";

const MAX_INIT_DATA_AGE_SECONDS = 60 * 60;
const FUTURE_CLOCK_TOLERANCE_SECONDS = 60;

export function validateEitaaInitData(initData, appToken, nowMs = Date.now()) {
  if (typeof initData !== "string" || initData.length === 0 || initData.length > 12_000) {
    return { valid: false, error: "invalid_init_data" };
  }
  if (typeof appToken !== "string" || appToken.length === 0) {
    return { valid: false, error: "auth_not_configured" };
  }

  const values = new Map();
  for (const [key, value] of new URLSearchParams(initData).entries()) {
    if (values.has(key)) return { valid: false, error: "duplicate_parameter" };
    values.set(key, value);
  }

  const receivedHash = values.get("hash");
  const authDateText = values.get("auth_date");
  const userText = values.get("user");
  if (!receivedHash || !/^[a-f0-9]{64}$/i.test(receivedHash) || !authDateText || !userText) {
    return { valid: false, error: "required_fields_missing" };
  }

  const authDate = Number(authDateText);
  if (!Number.isSafeInteger(authDate) || authDate <= 0) {
    return { valid: false, error: "invalid_auth_date" };
  }

  const ageSeconds = Math.floor(nowMs / 1000) - authDate;
  if (ageSeconds < -FUTURE_CLOCK_TOLERANCE_SECONDS) {
    return { valid: false, error: "auth_date_in_future" };
  }
  if (ageSeconds > MAX_INIT_DATA_AGE_SECONDS) {
    return { valid: false, error: "init_data_expired" };
  }

  let user;
  try {
    user = JSON.parse(userText);
  } catch {
    return { valid: false, error: "invalid_user_data" };
  }
  const userId = user && typeof user === "object" && !Array.isArray(user)
    ? user.id
    : null;
  const validUserId = (typeof userId === "number" &&
      Number.isSafeInteger(userId) && userId > 0 && userId <= 4_503_599_627_370_495) ||
    (typeof userId === "string" && /^[1-9][0-9]{0,15}$/.test(userId) &&
      BigInt(userId) <= 4_503_599_627_370_495n);

  if (!user || typeof user !== "object" || Array.isArray(user) ||
      !validUserId ||
      (typeof user.first_name === "string" && user.first_name.length > 128) ||
      (typeof user.username === "string" && user.username.length > 64)) {
    return { valid: false, error: "invalid_user_data" };
  }

  values.delete("hash");
  const dataCheckString = [...values.entries()]
    .sort(([keyA], [keyB]) => keyA < keyB ? -1 : keyA > keyB ? 1 : 0)
    .map(([key, value]) => `${key}=${value}`)
    .join("\n");

  const secretKey = crypto.createHmac("sha256", "WebAppData").update(appToken).digest();
  const calculatedHash = crypto.createHmac("sha256", secretKey).update(dataCheckString).digest();
  const suppliedHash = Buffer.from(receivedHash, "hex");
  if (suppliedHash.length !== calculatedHash.length ||
      !crypto.timingSafeEqual(calculatedHash, suppliedHash)) {
    return { valid: false, error: "invalid_signature" };
  }

  const rawStartParam = values.get("start_param") || "";
  const startParam = /^[A-Za-z0-9_-]{43}$/.test(rawStartParam) ? rawStartParam : null;

  return {
    valid: true,
    user: {
      id: String(user.id),
      firstName: typeof user.first_name === "string" ? user.first_name : "",
      username: typeof user.username === "string" ? user.username : null
    },
    authDate,
    startParam
  };
}
