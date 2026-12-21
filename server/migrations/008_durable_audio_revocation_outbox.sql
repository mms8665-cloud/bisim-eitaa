-- Durable, non-cascading LiveKit revocation queue.
-- A nullable participant identity is intentional: legacy floor leases predate
-- LiveKit and must not manufacture revocation jobs. Audio grants must never be
-- issued unless this opaque identity has been persisted on the lease.
ALTER TABLE group_audio_floors
  ADD COLUMN IF NOT EXISTS livekit_participant_identity TEXT;

ALTER TABLE group_audio_floors
  DROP CONSTRAINT IF EXISTS group_audio_floors_livekit_identity_length;

ALTER TABLE group_audio_floors
  ADD CONSTRAINT group_audio_floors_livekit_identity_length
  CHECK (
    livekit_participant_identity IS NULL OR
    char_length(livekit_participant_identity) BETWEEN 1 AND 128
  );

-- Deliberately no foreign keys: jobs must survive membership, group, and
-- account deletion so a worker can still revoke the remote participant.
CREATE TABLE IF NOT EXISTS group_audio_revocation_outbox (
  lease_id UUID PRIMARY KEY,
  group_id UUID NOT NULL,
  participant_identity TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT 'floor_removed'
    CHECK (reason IN ('floor_removed')),
  state TEXT NOT NULL DEFAULT 'pending'
    CHECK (state IN ('pending', 'processing', 'retry', 'completed')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  claimed_at TIMESTAMPTZ,
  claim_token UUID,
  last_error_code TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ,
  CONSTRAINT group_audio_revocation_claim_consistency CHECK (
    (state = 'processing' AND claimed_at IS NOT NULL AND claim_token IS NOT NULL) OR
    (state <> 'processing' AND claimed_at IS NULL AND claim_token IS NULL)
  ),
  CONSTRAINT group_audio_revocation_completion_consistency CHECK (
    (state = 'completed' AND completed_at IS NOT NULL) OR
    (state <> 'completed' AND completed_at IS NULL)
  ),
  CONSTRAINT group_audio_revocation_error_code_length CHECK (
    last_error_code IS NULL OR char_length(last_error_code) <= 120
  )
);

CREATE INDEX IF NOT EXISTS group_audio_revocation_due_idx
  ON group_audio_revocation_outbox (next_attempt_at, created_at)
  WHERE state IN ('pending', 'retry');

CREATE INDEX IF NOT EXISTS group_audio_revocation_group_state_idx
  ON group_audio_revocation_outbox (group_id, state);

-- Every removal path funnels through the floor DELETE trigger. This includes
-- explicit release, lease expiry, membership cascades, and group cascades.
CREATE OR REPLACE FUNCTION enqueue_group_audio_floor_revocation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.livekit_participant_identity IS NOT NULL THEN
    INSERT INTO group_audio_revocation_outbox
      (lease_id, group_id, participant_identity, reason)
    VALUES
      (OLD.lease_id, OLD.group_id, OLD.livekit_participant_identity, 'floor_removed')
    ON CONFLICT (lease_id) DO NOTHING;
  END IF;
  RETURN OLD;
END;
$$;

DROP TRIGGER IF EXISTS group_audio_floor_revocation_before_delete ON group_audio_floors;
CREATE TRIGGER group_audio_floor_revocation_before_delete
BEFORE DELETE ON group_audio_floors
FOR EACH ROW
EXECUTE FUNCTION enqueue_group_audio_floor_revocation();

-- Defensive database-level coverage for lifecycle transitions, including
-- future code paths that may not explicitly delete the floor row.
CREATE OR REPLACE FUNCTION clear_group_audio_floor_on_membership_inactive()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.status = 'active' AND NEW.status <> 'active' THEN
    DELETE FROM group_audio_floors
    WHERE group_id = NEW.group_id AND holder_eitaa_user_id = NEW.eitaa_user_id;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS group_audio_floor_membership_inactive ON group_memberships;
CREATE TRIGGER group_audio_floor_membership_inactive
AFTER UPDATE OF status ON group_memberships
FOR EACH ROW
EXECUTE FUNCTION clear_group_audio_floor_on_membership_inactive();

CREATE OR REPLACE FUNCTION clear_group_audio_floor_on_group_inactive()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.status = 'active' AND NEW.status <> 'active' THEN
    DELETE FROM group_audio_floors WHERE group_id = NEW.id;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS group_audio_floor_group_inactive ON groups;
CREATE TRIGGER group_audio_floor_group_inactive
AFTER UPDATE OF status ON groups
FOR EACH ROW
EXECUTE FUNCTION clear_group_audio_floor_on_group_inactive();
