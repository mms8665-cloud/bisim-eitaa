-- Track the one-time first-login welcome message without trusting the client.
ALTER TABLE users
  ADD COLUMN welcome_message_status TEXT NOT NULL DEFAULT 'not_eligible'
    CHECK (welcome_message_status IN ('not_eligible', 'pending', 'sending', 'sent', 'unknown')),
  ADD COLUMN welcome_message_sent_at TIMESTAMPTZ,
  ADD COLUMN welcome_message_attempted_at TIMESTAMPTZ,
  ADD CONSTRAINT users_welcome_message_sent_timestamp CHECK (
    (welcome_message_status = 'sent' AND welcome_message_sent_at IS NOT NULL) OR
    (welcome_message_status <> 'sent' AND welcome_message_sent_at IS NULL)
  );
