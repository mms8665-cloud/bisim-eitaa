-- Ensure every floor deletion terminalizes its linked turn.
-- The revocation outbox BEFORE DELETE trigger runs first; this AFTER DELETE
-- trigger only closes the durable turn state. Pending revocation still blocks
-- the next claim until the LiveKit worker confirms it.
CREATE OR REPLACE FUNCTION close_group_audio_turn_after_floor_delete()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  current_state TEXT;
BEGIN
  IF OLD.turn_id IS NULL THEN
    RETURN OLD;
  END IF;

  SELECT state INTO current_state
  FROM group_audio_turns
  WHERE turn_id = OLD.turn_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'audio_turn_missing_for_floor';
  END IF;

  IF current_state = 'creating' THEN
    UPDATE group_audio_turns
    SET state = 'failed', ended_at = NOW(), updated_at = NOW()
    WHERE turn_id = OLD.turn_id;
  ELSIF current_state = 'active' THEN
    UPDATE group_audio_turns
    SET state = 'ending', updated_at = NOW()
    WHERE turn_id = OLD.turn_id;
    UPDATE group_audio_turns
    SET state = 'ended', ended_at = NOW(), updated_at = NOW()
    WHERE turn_id = OLD.turn_id;
  ELSIF current_state = 'ending' THEN
    UPDATE group_audio_turns
    SET state = 'ended', ended_at = NOW(), updated_at = NOW()
    WHERE turn_id = OLD.turn_id;
  END IF;

  RETURN OLD;
END;
$$;

DROP TRIGGER IF EXISTS group_audio_turn_close_after_floor_delete ON group_audio_floors;
CREATE TRIGGER group_audio_turn_close_after_floor_delete
AFTER DELETE ON group_audio_floors
FOR EACH ROW
EXECUTE FUNCTION close_group_audio_turn_after_floor_delete();
