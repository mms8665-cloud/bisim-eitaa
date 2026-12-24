-- Bind an offered FIFO request to its turn in the same transaction.
-- "accepted" is an internal transition only; committed rows are consumed.
ALTER TABLE group_audio_queue_requests
  ADD COLUMN IF NOT EXISTS turn_id UUID;

ALTER TABLE group_audio_queue_requests
  ADD CONSTRAINT group_audio_queue_request_turn_fk
  FOREIGN KEY (turn_id) REFERENCES group_audio_turns (turn_id)
  ON DELETE RESTRICT;

CREATE UNIQUE INDEX IF NOT EXISTS group_audio_queue_request_turn_unique_idx
  ON group_audio_queue_requests (turn_id)
  WHERE turn_id IS NOT NULL;

UPDATE group_audio_queue_requests
SET status = 'expired',
    offered_at = NULL,
    offer_expires_at = NULL,
    accepted_at = NULL,
    updated_at = NOW()
WHERE status = 'accepted';

ALTER TABLE group_audio_queue_requests
  DROP CONSTRAINT IF EXISTS group_audio_queue_requests_status_check;
ALTER TABLE group_audio_queue_requests
  DROP CONSTRAINT IF EXISTS group_audio_queue_requests_offer_window_check;
ALTER TABLE group_audio_queue_requests
  DROP CONSTRAINT IF EXISTS group_audio_queue_requests_acceptance_check;

ALTER TABLE group_audio_queue_requests
  ADD CONSTRAINT group_audio_queue_requests_status_check
  CHECK (status IN ('queued', 'offered', 'accepted', 'consumed', 'completed', 'cancelled', 'expired'));

ALTER TABLE group_audio_queue_requests
  ADD CONSTRAINT group_audio_queue_requests_offer_window_check
  CHECK (
    (status IN ('offered', 'accepted') AND offered_at IS NOT NULL AND offer_expires_at IS NOT NULL)
    OR (status NOT IN ('offered', 'accepted') AND offered_at IS NULL AND offer_expires_at IS NULL)
  );

ALTER TABLE group_audio_queue_requests
  ADD CONSTRAINT group_audio_queue_requests_acceptance_check
  CHECK (
    (status IN ('accepted', 'consumed', 'completed') AND accepted_at IS NOT NULL)
    OR (status NOT IN ('accepted', 'consumed', 'completed') AND accepted_at IS NULL)
  );

-- A consumed request remains active until its turn reaches a terminal state.
DROP INDEX IF EXISTS group_audio_queue_one_active_request_per_member_idx;
CREATE UNIQUE INDEX group_audio_queue_one_active_request_per_member_idx
  ON group_audio_queue_requests (group_id, requester_eitaa_user_id)
  WHERE status IN ('queued', 'offered', 'accepted', 'consumed');

-- A terminal turn completes its queue request. Queue advancement still waits
-- for the revocation outbox, checked separately by the queue repository.
CREATE OR REPLACE FUNCTION complete_group_audio_queue_request_on_turn_close()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.state IN ('ended', 'failed')
     AND OLD.state NOT IN ('ended', 'failed') THEN
    UPDATE group_audio_queue_requests
    SET status = 'completed',
        offered_at = NULL,
        offer_expires_at = NULL,
        updated_at = NOW()
    WHERE turn_id = NEW.turn_id AND status = 'consumed';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS group_audio_queue_request_turn_close ON group_audio_turns;
CREATE TRIGGER group_audio_queue_request_turn_close
AFTER UPDATE OF state ON group_audio_turns
FOR EACH ROW
EXECUTE FUNCTION complete_group_audio_queue_request_on_turn_close();
