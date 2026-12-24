-- Durable FIFO queue for push-to-talk requests.
-- An accepted request is a short-lived handoff state; the PTT turn is created
-- only after the user explicitly presses within the offer window.
CREATE TABLE IF NOT EXISTS group_audio_queue_requests (
  request_id UUID PRIMARY KEY,
  group_id UUID NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  requester_eitaa_user_id TEXT NOT NULL,
  queue_position BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE,
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'offered', 'accepted', 'cancelled', 'expired')),
  offered_at TIMESTAMPTZ,
  offer_expires_at TIMESTAMPTZ,
  accepted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT group_audio_queue_member_fk
    FOREIGN KEY (group_id, requester_eitaa_user_id)
    REFERENCES group_memberships (group_id, eitaa_user_id) ON DELETE CASCADE,
  CONSTRAINT group_audio_queue_offer_window CHECK (
    (status IN ('offered', 'accepted') AND offered_at IS NOT NULL AND offer_expires_at IS NOT NULL)
    OR (status NOT IN ('offered', 'accepted') AND offered_at IS NULL AND offer_expires_at IS NULL)
  ),
  CONSTRAINT group_audio_queue_acceptance CHECK (
    (status = 'accepted' AND accepted_at IS NOT NULL)
    OR (status <> 'accepted' AND accepted_at IS NULL)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS group_audio_queue_one_active_request_per_member_idx
  ON group_audio_queue_requests (group_id, requester_eitaa_user_id)
  WHERE status IN ('queued', 'offered', 'accepted');
CREATE UNIQUE INDEX IF NOT EXISTS group_audio_queue_one_current_offer_idx
  ON group_audio_queue_requests (group_id)
  WHERE status IN ('offered', 'accepted');
CREATE INDEX IF NOT EXISTS group_audio_queue_fifo_idx
  ON group_audio_queue_requests (group_id, queue_position)
  WHERE status = 'queued';
