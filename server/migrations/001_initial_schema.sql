-- Bisim Eitaa initial PostgreSQL schema.
-- Apply with a migration runner or psql to a newly provisioned database.
-- This file is a schema definition; it has not been executed against a live database.


CREATE TABLE IF NOT EXISTS users (
  eitaa_user_id TEXT PRIMARY KEY,
  first_name TEXT NOT NULL DEFAULT '',
  username TEXT,
  welcome_message_status TEXT NOT NULL DEFAULT 'not_eligible'
    CHECK (welcome_message_status IN ('not_eligible', 'pending', 'sending', 'sent', 'unknown')),
  welcome_message_sent_at TIMESTAMPTZ,
  welcome_message_attempted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT users_eitaa_user_id_length CHECK (char_length(eitaa_user_id) BETWEEN 1 AND 128),
  CONSTRAINT users_first_name_length CHECK (char_length(first_name) <= 128),
  CONSTRAINT users_username_length CHECK (username IS NULL OR char_length(username) <= 64),
  CONSTRAINT users_welcome_message_sent_timestamp CHECK (
    (welcome_message_status = 'sent' AND welcome_message_sent_at IS NOT NULL) OR
    (welcome_message_status <> 'sent' AND welcome_message_sent_at IS NULL)
  )
);

CREATE TABLE IF NOT EXISTS groups (
  id UUID PRIMARY KEY,
  name VARCHAR(60) NOT NULL,
  category TEXT NOT NULL CHECK (category IN ('factory', 'workshop', 'warehouse', 'security', 'services', 'other')),
  visibility TEXT NOT NULL CHECK (visibility IN ('private', 'approval', 'public')),
  created_by TEXT NOT NULL UNIQUE REFERENCES users(eitaa_user_id) ON DELETE RESTRICT,
  owner_id TEXT NOT NULL REFERENCES users(eitaa_user_id) ON DELETE RESTRICT,
  max_members SMALLINT NOT NULL DEFAULT 20,
  CONSTRAINT groups_max_members_exactly_20 CHECK (max_members = 20),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended', 'deleted')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at TIMESTAMPTZ,
  CONSTRAINT groups_name_not_blank CHECK (length(btrim(name)) > 0),
  CONSTRAINT groups_deleted_timestamp CHECK (
    (status = 'deleted' AND deleted_at IS NOT NULL) OR
    (status <> 'deleted' AND deleted_at IS NULL)
  )
);

CREATE TABLE IF NOT EXISTS group_memberships (
  group_id UUID NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  eitaa_user_id TEXT NOT NULL REFERENCES users(eitaa_user_id) ON DELETE RESTRICT,
  role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('owner', 'deputy', 'member')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'left', 'banned', 'removed')),
  joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (group_id, eitaa_user_id)
);

CREATE INDEX IF NOT EXISTS group_memberships_user_status_idx
  ON group_memberships (eitaa_user_id, status);
CREATE INDEX IF NOT EXISTS group_memberships_group_status_role_idx
  ON group_memberships (group_id, status, role);

CREATE TABLE IF NOT EXISTS group_invites (
  id UUID PRIMARY KEY,
  group_id UUID NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  token_hash CHAR(64) NOT NULL UNIQUE,
  invited_eitaa_user_id TEXT NOT NULL REFERENCES users(eitaa_user_id) ON DELETE RESTRICT,
  created_by TEXT NOT NULL REFERENCES users(eitaa_user_id) ON DELETE RESTRICT,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT group_invites_hash_format CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT group_invites_expiry CHECK (expires_at > created_at)
);

CREATE INDEX IF NOT EXISTS group_invites_target_idx
  ON group_invites (invited_eitaa_user_id, expires_at)
  WHERE used_at IS NULL;

CREATE TABLE IF NOT EXISTS group_audit_log (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  group_id UUID REFERENCES groups(id) ON DELETE SET NULL,
  actor_eitaa_user_id TEXT REFERENCES users(eitaa_user_id) ON DELETE SET NULL,
  event_type TEXT NOT NULL,
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT group_audit_event_type_length CHECK (char_length(event_type) BETWEEN 1 AND 80)
);

CREATE INDEX IF NOT EXISTS group_audit_log_group_created_idx
  ON group_audit_log (group_id, created_at DESC);

