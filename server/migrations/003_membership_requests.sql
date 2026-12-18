-- Group membership requests for approval-based and public groups.
-- Private groups remain invitation-only.

CREATE TABLE IF NOT EXISTS group_membership_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id UUID NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  eitaa_user_id TEXT NOT NULL REFERENCES users(eitaa_user_id) ON DELETE RESTRICT,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'approved', 'rejected')),
  requested_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  decided_at TIMESTAMPTZ,
  decided_by TEXT REFERENCES users(eitaa_user_id) ON DELETE SET NULL,
  CONSTRAINT group_membership_request_decision_state CHECK (
    (status = 'pending' AND decided_at IS NULL AND decided_by IS NULL) OR
    (status <> 'pending' AND decided_at IS NOT NULL AND decided_by IS NOT NULL)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS group_membership_requests_pending_unique_idx
  ON group_membership_requests (group_id, eitaa_user_id)
  WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS group_membership_requests_group_pending_idx
  ON group_membership_requests (group_id, requested_at ASC)
  WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS group_membership_requests_user_status_idx
  ON group_membership_requests (eitaa_user_id, status, requested_at DESC);
