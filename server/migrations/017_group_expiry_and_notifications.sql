-- Free-only release: every group expires 45 days after creation.
ALTER TABLE groups
  ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ;

UPDATE groups
SET expires_at = created_at + INTERVAL '45 days'
WHERE expires_at IS NULL;

ALTER TABLE groups
  ALTER COLUMN expires_at SET DEFAULT (NOW() + INTERVAL '45 days'),
  ALTER COLUMN expires_at SET NOT NULL;

CREATE INDEX IF NOT EXISTS groups_expiry_due_idx
  ON groups (expires_at, id)
  WHERE status <> 'deleted';

-- In-app notices are durable and independent of Eitaa write permission.
-- group_id intentionally has no FK so the final expiry notice survives deletion.
CREATE TABLE IF NOT EXISTS user_notifications (
  id UUID PRIMARY KEY,
  recipient_eitaa_user_id TEXT NOT NULL
    REFERENCES users(eitaa_user_id) ON DELETE CASCADE,
  group_id UUID,
  kind TEXT NOT NULL CHECK (kind IN ('group_expiry_reminder', 'group_expired')),
  event_key TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL CHECK (char_length(title) BETWEEN 1 AND 160),
  body TEXT NOT NULL CHECK (char_length(body) BETWEEN 1 AND 1000),
  available_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  read_at TIMESTAMPTZ,
  CONSTRAINT user_notifications_event_key_length CHECK (char_length(event_key) BETWEEN 1 AND 200)
);

CREATE INDEX IF NOT EXISTS user_notifications_recipient_unread_idx
  ON user_notifications (recipient_eitaa_user_id, available_at DESC, created_at DESC)
  WHERE read_at IS NULL;
