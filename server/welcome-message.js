const EITAAYAR_SEND_MESSAGE_URL = "https://eitaayar.ir/api/app/sendMessage";

async function setDeliveryStatus(pool, userId, status) {
  await pool.query(
    `UPDATE users
     SET welcome_message_status = $2,
         welcome_message_sent_at = CASE WHEN $2 = 'sent' THEN NOW() ELSE NULL END
     WHERE eitaa_user_id = $1 AND welcome_message_status = 'sending'`,
    [userId, status]
  );
}

export async function deliverWelcomeMessage(pool, {
  user,
  appToken,
  fetchImpl = globalThis.fetch
} = {}) {
  if (!pool || typeof pool.connect !== "function" ||
      typeof pool.query !== "function") {
    return { ok: false, error: "database_not_configured" };
  }
  if (typeof appToken !== "string" || !appToken ||
      typeof fetchImpl !== "function") {
    return { ok: false, error: "welcome_message_not_configured" };
  }
  if (!user || typeof user.id !== "string" ||
      !/^[1-9][0-9]{0,15}$/.test(user.id) ||
      !Number.isSafeInteger(Number(user.id)) ||
      (typeof user.firstName !== "string" || user.firstName.length > 128)) {
    return { ok: false, error: "invalid_authenticated_user" };
  }

  const client = await pool.connect();
  let claimStatus;
  try {
    await client.query("BEGIN");
    const result = await client.query(
      `SELECT welcome_message_status
       FROM users
       WHERE eitaa_user_id = $1
       FOR UPDATE`,
      [user.id]
    );
    if (result.rowCount !== 1) {
      await client.query("ROLLBACK");
      return { ok: false, error: "account_not_found" };
    }

    claimStatus = result.rows[0].welcome_message_status;
    if (claimStatus === "sent") {
      await client.query("COMMIT");
      return { ok: true, alreadySent: true };
    }
    if (claimStatus !== "pending") {
      await client.query("COMMIT");
      return {
        ok: false,
        error: claimStatus === "sending" ? "welcome_message_in_progress" :
          claimStatus === "unknown" ? "welcome_message_delivery_unknown" :
          "welcome_message_not_eligible"
      };
    }

    await client.query(
      `UPDATE users
       SET welcome_message_status = 'sending',
           welcome_message_attempted_at = NOW()
       WHERE eitaa_user_id = $1 AND welcome_message_status = 'pending'`,
      [user.id]
    );
    await client.query("COMMIT");
  } catch {
    try { await client.query("ROLLBACK"); } catch {}
    return { ok: false, error: "welcome_message_claim_failed" };
  } finally {
    client.release();
  }

  const firstName = user.firstName.trim() || "دوست عزیز";
  const message = `سلام ${firstName}، به بیسیم ایتا خوش آمدید! برای شروع، یک گروه بسازید یا با دعوت مدیر به گروه بپیوندید.`;

  let response;
  let result;
  try {
    response = await fetchImpl(EITAAYAR_SEND_MESSAGE_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        token: appToken,
        chat_id: Number(user.id),
        text: message
      }),
      signal: AbortSignal.timeout(10_000)
    });
    if (!response || response.ok !== true) {
      // A non-success HTTP response is not proof that the remote service rejected
      // the message. Do not retry automatically or trust a success-shaped body.
      try { await setDeliveryStatus(pool, user.id, "unknown"); } catch {}
      return { ok: false, error: "welcome_message_delivery_unknown" };
    }
    result = await response.json();
  } catch {
    // The remote service may have accepted the message before the connection failed.
    // Keep the state as unknown so an automatic retry cannot send a duplicate.
    try { await setDeliveryStatus(pool, user.id, "unknown"); } catch {}
    return { ok: false, error: "welcome_message_delivery_unknown" };
  }

  if (response.ok === true && result && result.ok === true) {
    try {
      await setDeliveryStatus(pool, user.id, "sent");
      return { ok: true, sent: true };
    } catch {
      // The message was accepted remotely. Do not retry and risk a duplicate.
      return { ok: false, error: "welcome_message_delivery_unknown" };
    }
  }

  // Only an explicit provider rejection is safe to retry. A contradictory
  // HTTP status/body or an unrecognized response may mean the message was
  // accepted remotely, so keep the account locked against duplicate sends.
  if (!result || result.ok !== false) {
    try { await setDeliveryStatus(pool, user.id, "unknown"); } catch {}
    return { ok: false, error: "welcome_message_delivery_unknown" };
  }

  try {
    await setDeliveryStatus(pool, user.id, "pending");
  } catch {
    return { ok: false, error: "welcome_message_delivery_unknown" };
  }
  return { ok: false, error: "welcome_message_rejected" };
}
