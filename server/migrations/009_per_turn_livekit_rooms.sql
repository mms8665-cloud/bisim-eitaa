-- Durable per-turn LiveKit room identity.
-- Room names are backend-generated, globally unique and never reusable.
-- Legacy leases/outbox jobs used group_id as their LiveKit room name; preserve
-- that exact target while migrating so old revocation work remains actionable.

CREATE TABLE IF NOT EXISTS group_audio_turns (
  turn_id UUID PRIMARY KEY,
  group_id UUID NOT NULL,
  lease_id UUID NOT NULL UNIQUE,
  participant_identity TEXT NOT NULL,
  room_name TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL DEFAULT 'creating'
    CHECK (state IN ('creating', 'active', 'ending', 'ended', 'failed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  activated_at TIMESTAMPTZ,
  ended_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT group_audio_turn_binding_unique UNIQUE (turn_id, group_id, lease_id, room_name, participant_identity),
  CONSTRAINT group_audio_turn_participant_identity_length CHECK (char_length(participant_identity) BETWEEN 1 AND 128),
  CONSTRAINT group_audio_turn_room_name_format CHECK (
    room_name ~ '^bisim-turn-[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
  ),
  CONSTRAINT group_audio_turn_activation_consistency CHECK (
    state = 'failed' OR
    (state = 'creating' AND activated_at IS NULL) OR
    (state IN ('active', 'ending', 'ended') AND activated_at IS NOT NULL)
  ),
  CONSTRAINT group_audio_turn_end_consistency CHECK (
    (state IN ('ended', 'failed') AND ended_at IS NOT NULL) OR
    (state IN ('creating', 'active', 'ending') AND ended_at IS NULL)
  )
);

-- A group can have only one turn that has not reached a terminal state.
CREATE UNIQUE INDEX IF NOT EXISTS group_audio_turns_one_open_per_group_idx
  ON group_audio_turns (group_id)
  WHERE state IN ('creating', 'active', 'ending');

CREATE INDEX IF NOT EXISTS group_audio_turns_group_created_idx
  ON group_audio_turns (group_id, created_at DESC);

-- A turn's room name is an immutable security boundary. Keep the small
-- tombstone row permanently; deleting it would permit accidental room reuse.
CREATE OR REPLACE FUNCTION protect_group_audio_turn_room_identity()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'audio_turn_identity_is_permanent';
  END IF;
  IF NEW.room_name <> OLD.room_name THEN
    RAISE EXCEPTION 'audio_turn_room_name_is_immutable';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS group_audio_turn_room_identity_immutable ON group_audio_turns;
CREATE TRIGGER group_audio_turn_room_identity_immutable
BEFORE UPDATE OF room_name OR DELETE ON group_audio_turns
FOR EACH ROW
EXECUTE FUNCTION protect_group_audio_turn_room_identity();
 
CREATE OR REPLACE FUNCTION protect_group_audio_turn_lifecycle()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.turn_id IS DISTINCT FROM OLD.turn_id
     OR NEW.group_id IS DISTINCT FROM OLD.group_id
     OR NEW.participant_identity IS DISTINCT FROM OLD.participant_identity
     OR NEW.lease_id IS DISTINCT FROM OLD.lease_id THEN
    RAISE EXCEPTION 'audio_turn_binding_is_immutable';
  END IF;

  IF NEW.state IS DISTINCT FROM OLD.state THEN
    IF OLD.state = 'creating' AND NEW.state NOT IN ('active', 'failed') THEN
      RAISE EXCEPTION 'invalid_audio_turn_state_transition';
    ELSIF OLD.state = 'active' AND NEW.state NOT IN ('ending', 'failed') THEN
      RAISE EXCEPTION 'invalid_audio_turn_state_transition';
    ELSIF OLD.state = 'ending' AND NEW.state NOT IN ('ended', 'failed') THEN
      RAISE EXCEPTION 'invalid_audio_turn_state_transition';
    ELSIF OLD.state IN ('ended', 'failed') THEN
      RAISE EXCEPTION 'audio_turn_state_is_terminal';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS group_audio_turn_lifecycle_guard ON group_audio_turns;
CREATE TRIGGER group_audio_turn_lifecycle_guard
BEFORE UPDATE ON group_audio_turns
FOR EACH ROW
EXECUTE FUNCTION protect_group_audio_turn_lifecycle();

ALTER TABLE group_audio_floors
  ADD COLUMN IF NOT EXISTS livekit_room_name TEXT,
  ADD COLUMN IF NOT EXISTS turn_id UUID;

-- Before this migration, the worker targeted group_id::text. Backfill that
-- exact value for any legacy lease with a persisted participant identity.
UPDATE group_audio_floors
SET livekit_room_name = group_id::text
WHERE livekit_participant_identity IS NOT NULL
  AND livekit_room_name IS NULL;

ALTER TABLE group_audio_floors
  DROP CONSTRAINT IF EXISTS group_audio_floors_room_identity_consistency;
ALTER TABLE group_audio_floors
  ADD CONSTRAINT group_audio_floors_room_identity_consistency CHECK (
    (livekit_participant_identity IS NULL OR livekit_room_name IS NOT NULL) AND
    (livekit_room_name IS NULL OR char_length(livekit_room_name) BETWEEN 1 AND 128)
  );

ALTER TABLE group_audio_floors
  DROP CONSTRAINT IF EXISTS group_audio_floors_turn_fk;
ALTER TABLE group_audio_floors
  ADD CONSTRAINT group_audio_floors_turn_fk
  FOREIGN KEY (turn_id, group_id, lease_id, livekit_room_name, livekit_participant_identity)
  REFERENCES group_audio_turns (turn_id, group_id, lease_id, room_name, participant_identity)
  ON DELETE RESTRICT;

CREATE UNIQUE INDEX IF NOT EXISTS group_audio_floors_turn_id_unique_idx
  ON group_audio_floors (turn_id)
  WHERE turn_id IS NOT NULL;

ALTER TABLE group_audio_revocation_outbox
  ADD COLUMN IF NOT EXISTS livekit_room_name TEXT,
  ADD COLUMN IF NOT EXISTS turn_id UUID;

-- Preserve the exact legacy room target. Outbox rows intentionally have no FK
-- to turn/group/member tables so they survive deletion and cleanup operations.
UPDATE group_audio_revocation_outbox
SET livekit_room_name = group_id::text
WHERE livekit_room_name IS NULL;

ALTER TABLE group_audio_revocation_outbox
  ALTER COLUMN livekit_room_name SET NOT NULL;

ALTER TABLE group_audio_revocation_outbox
  DROP CONSTRAINT IF EXISTS group_audio_revocation_room_name_length;
ALTER TABLE group_audio_revocation_outbox
  ADD CONSTRAINT group_audio_revocation_room_name_length
  CHECK (char_length(livekit_room_name) BETWEEN 1 AND 128);

CREATE INDEX IF NOT EXISTS group_audio_revocation_room_turn_idx
  ON group_audio_revocation_outbox (livekit_room_name, turn_id);

-- Replace the original trigger function so every future removal copies the
-- exact room and turn identity in the same transaction as floor deletion.
CREATE OR REPLACE FUNCTION enqueue_group_audio_floor_revocation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.livekit_participant_identity IS NOT NULL THEN
    IF OLD.livekit_room_name IS NULL THEN
      RAISE EXCEPTION 'audio_floor_room_identity_missing';
    END IF;
    INSERT INTO group_audio_revocation_outbox
      (lease_id, group_id, participant_identity, livekit_room_name, turn_id, reason)
    VALUES
      (OLD.lease_id, OLD.group_id, OLD.livekit_participant_identity,
       OLD.livekit_room_name, OLD.turn_id, 'floor_removed')
    ON CONFLICT (lease_id) DO NOTHING;
  END IF;
  RETURN OLD;
END;
$$;
