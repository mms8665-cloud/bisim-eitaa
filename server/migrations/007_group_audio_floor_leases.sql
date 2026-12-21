-- One current push-to-talk floor lease per group.
-- A lease can only reference an existing membership; account/group deletion cascades.
CREATE TABLE IF NOT EXISTS group_audio_floors (
  group_id UUID PRIMARY KEY REFERENCES groups(id) ON DELETE CASCADE,
  holder_eitaa_user_id TEXT NOT NULL,
  lease_id UUID NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT group_audio_floors_expiry CHECK (expires_at > created_at),
  CONSTRAINT group_audio_floors_membership_fk
    FOREIGN KEY (group_id, holder_eitaa_user_id)
    REFERENCES group_memberships (group_id, eitaa_user_id)
    ON DELETE CASCADE
);
