-- Persist client retry keys so an ambiguous create-turn response cannot create
-- another turn or accidentally grant a second speaker turn.
CREATE TABLE IF NOT EXISTS group_audio_turn_requests (
  request_key UUID PRIMARY KEY,
  group_id UUID NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  requester_eitaa_user_id TEXT NOT NULL REFERENCES users(eitaa_user_id) ON DELETE CASCADE,
  turn_id UUID NOT NULL UNIQUE REFERENCES group_audio_turns(turn_id) ON DELETE RESTRICT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS group_audio_turn_requests_actor_group_idx
  ON group_audio_turn_requests (requester_eitaa_user_id, group_id, created_at DESC);
