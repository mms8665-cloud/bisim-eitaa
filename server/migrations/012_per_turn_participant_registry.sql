-- Per-turn participant registry and one durable revocation job per participant.
-- Existing lease-level jobs are retained with generated revocation IDs.

ALTER TABLE group_audio_revocation_outbox
  ADD COLUMN IF NOT EXISTS revocation_id UUID,
  ADD COLUMN IF NOT EXISTS participant_id UUID;

UPDATE group_audio_revocation_outbox
SET revocation_id = gen_random_uuid()
WHERE revocation_id IS NULL;

ALTER TABLE group_audio_revocation_outbox
  ALTER COLUMN revocation_id SET NOT NULL,
  ALTER COLUMN revocation_id SET DEFAULT gen_random_uuid();

ALTER TABLE group_audio_revocation_outbox
  DROP CONSTRAINT IF EXISTS group_audio_revocation_outbox_pkey;
ALTER TABLE group_audio_revocation_outbox
  ADD CONSTRAINT group_audio_revocation_outbox_pkey PRIMARY KEY (revocation_id);

CREATE UNIQUE INDEX IF NOT EXISTS group_audio_revocation_lease_participant_unique
  ON group_audio_revocation_outbox (lease_id, participant_identity);
CREATE INDEX IF NOT EXISTS group_audio_revocation_participant_idx
  ON group_audio_revocation_outbox (participant_id)
  WHERE participant_id IS NOT NULL;

ALTER TABLE group_audio_turns
  ADD CONSTRAINT group_audio_turn_participant_parent_unique
  UNIQUE (turn_id, group_id, lease_id, room_name);

CREATE TABLE IF NOT EXISTS group_audio_turn_participants (
  participant_id UUID PRIMARY KEY,
  turn_id UUID NOT NULL,
  group_id UUID NOT NULL,
  lease_id UUID NOT NULL,
  room_name TEXT NOT NULL,
  member_eitaa_user_id TEXT NOT NULL,
  participant_identity TEXT NOT NULL UNIQUE,
  role TEXT NOT NULL CHECK (role IN ('speaker', 'listener')),
  state TEXT NOT NULL DEFAULT 'active'
    CHECK (state IN ('active', 'revoking', 'revoked')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  revoked_at TIMESTAMPTZ,
  CONSTRAINT group_audio_turn_participant_turn_fk
    FOREIGN KEY (turn_id, group_id, lease_id, room_name)
    REFERENCES group_audio_turns (turn_id, group_id, lease_id, room_name)
    ON DELETE RESTRICT,
  CONSTRAINT group_audio_turn_participant_member_fk
    FOREIGN KEY (group_id, member_eitaa_user_id)
    REFERENCES group_memberships (group_id, eitaa_user_id)
    ON DELETE CASCADE,
  CONSTRAINT group_audio_turn_participant_revoked_consistency CHECK (
    (state = 'revoked' AND revoked_at IS NOT NULL) OR
    (state <> 'revoked' AND revoked_at IS NULL)
  ),
  CONSTRAINT group_audio_turn_participant_unique_member
    UNIQUE (turn_id, member_eitaa_user_id)
);

CREATE INDEX IF NOT EXISTS group_audio_turn_participants_turn_state_idx
  ON group_audio_turn_participants (turn_id, state);
CREATE INDEX IF NOT EXISTS group_audio_turn_participants_member_idx
  ON group_audio_turn_participants (group_id, member_eitaa_user_id, state);

-- Every participant transition to revoking creates a separate durable job.
CREATE OR REPLACE FUNCTION enqueue_group_audio_participant_revocation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.state = 'active' THEN
    IF TG_OP = 'DELETE' THEN
      INSERT INTO group_audio_revocation_outbox
        (lease_id, group_id, participant_identity, livekit_room_name,
         turn_id, participant_id, reason)
      VALUES
        (OLD.lease_id, OLD.group_id, OLD.participant_identity, OLD.room_name,
         OLD.turn_id, OLD.participant_id, 'floor_removed')
      ON CONFLICT (lease_id, participant_identity) DO NOTHING;
    ELSIF NEW.state = 'revoking' THEN
      INSERT INTO group_audio_revocation_outbox
        (lease_id, group_id, participant_identity, livekit_room_name,
         turn_id, participant_id, reason)
      VALUES
        (OLD.lease_id, OLD.group_id, OLD.participant_identity, OLD.room_name,
         OLD.turn_id, OLD.participant_id, 'floor_removed')
      ON CONFLICT (lease_id, participant_identity) DO NOTHING;
    END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS group_audio_participant_revocation_before_update ON group_audio_turn_participants;
DROP TRIGGER IF EXISTS group_audio_participant_revocation_before_delete ON group_audio_turn_participants;
CREATE TRIGGER group_audio_participant_revocation_before_update
BEFORE UPDATE OF state ON group_audio_turn_participants
FOR EACH ROW
EXECUTE FUNCTION enqueue_group_audio_participant_revocation();
CREATE TRIGGER group_audio_participant_revocation_before_delete
BEFORE DELETE ON group_audio_turn_participants
FOR EACH ROW
EXECUTE FUNCTION enqueue_group_audio_participant_revocation();

-- Floor deletion still enqueues the speaker even for legacy turns that do not
-- have a participant-registry row. If present, link the job to that row.
CREATE OR REPLACE FUNCTION enqueue_group_audio_floor_revocation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  matched_participant_id UUID;
BEGIN
  IF OLD.livekit_participant_identity IS NOT NULL THEN
    IF OLD.livekit_room_name IS NULL THEN
      RAISE EXCEPTION 'audio_floor_room_identity_missing';
    END IF;
    SELECT participant_id INTO matched_participant_id
    FROM group_audio_turn_participants
    WHERE turn_id = OLD.turn_id
      AND participant_identity = OLD.livekit_participant_identity
      AND state <> 'revoked'
    LIMIT 1;

    INSERT INTO group_audio_revocation_outbox
      (lease_id, group_id, participant_identity, livekit_room_name,
       turn_id, participant_id, reason)
    VALUES
      (OLD.lease_id, OLD.group_id, OLD.livekit_participant_identity,
       OLD.livekit_room_name, OLD.turn_id, matched_participant_id, 'floor_removed')
    ON CONFLICT (lease_id, participant_identity) DO NOTHING;
  END IF;
  RETURN OLD;
END;
$$;

-- Ending/failing a turn revokes every listener and speaker, not only the floor holder.
CREATE OR REPLACE FUNCTION revoke_group_audio_turn_participants_on_close()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.state IN ('ending', 'ended', 'failed')
     AND OLD.state NOT IN ('ending', 'ended', 'failed') THEN
    UPDATE group_audio_turn_participants
    SET state = 'revoking', updated_at = NOW()
    WHERE turn_id = NEW.turn_id AND state = 'active';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS group_audio_turn_participants_close ON group_audio_turns;
CREATE TRIGGER group_audio_turn_participants_close
AFTER UPDATE OF state ON group_audio_turns
FOR EACH ROW
EXECUTE FUNCTION revoke_group_audio_turn_participants_on_close();

-- A member losing active status immediately queues all their current listeners.
CREATE OR REPLACE FUNCTION revoke_group_audio_member_participants_on_inactive()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.status = 'active' AND NEW.status <> 'active' THEN
    UPDATE group_audio_turn_participants
    SET state = 'revoking', updated_at = NOW()
    WHERE group_id = NEW.group_id
      AND member_eitaa_user_id = NEW.eitaa_user_id
      AND state = 'active';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS group_audio_member_participants_inactive ON group_memberships;
CREATE TRIGGER group_audio_member_participants_inactive
AFTER UPDATE OF status ON group_memberships
FOR EACH ROW
EXECUTE FUNCTION revoke_group_audio_member_participants_on_inactive();
