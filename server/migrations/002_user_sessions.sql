-- Persistent bearer sessions. Only SHA-256 token hashes are stored.
BEGIN;

CREATE TABLE IF NOT EXISTS user_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash CHAR(64) NOT NULL UNIQUE,
  eitaa_user_id TEXT NOT NULL REFERENCES users(eitaa_user_id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  CONSTRAINT user_sessions_hash_format CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT user_sessions_expiry CHECK (expires_at > created_at)
);

CREATE INDEX IF NOT EXISTS user_sessions_user_expiry_idx
  ON user_sessions (eitaa_user_id, expires_at DESC)
  WHERE revoked_at IS NULL;

COMMIT;
