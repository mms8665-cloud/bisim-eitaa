-- Prepare relational data for transactional account deletion.
-- Groups currently owned by a deleted account are removed by the deletion service.
-- Historical references in surviving groups are anonymized rather than blocking deletion.

ALTER TABLE groups
  ALTER COLUMN created_by DROP NOT NULL;

ALTER TABLE groups
  DROP CONSTRAINT IF EXISTS groups_created_by_fkey;

ALTER TABLE groups
  ADD CONSTRAINT groups_created_by_fkey
  FOREIGN KEY (created_by) REFERENCES users(eitaa_user_id) ON DELETE SET NULL;

ALTER TABLE group_invites
  ALTER COLUMN created_by DROP NOT NULL;

ALTER TABLE group_invites
  DROP CONSTRAINT IF EXISTS group_invites_created_by_fkey;

ALTER TABLE group_invites
  ADD CONSTRAINT group_invites_created_by_fkey
  FOREIGN KEY (created_by) REFERENCES users(eitaa_user_id) ON DELETE SET NULL;

ALTER TABLE group_membership_requests
  DROP CONSTRAINT IF EXISTS group_membership_requests_decided_by_fkey;

ALTER TABLE group_membership_requests
  ADD CONSTRAINT group_membership_requests_decided_by_fkey
  FOREIGN KEY (decided_by) REFERENCES users(eitaa_user_id) ON DELETE SET NULL;

ALTER TABLE group_membership_requests
  DROP CONSTRAINT IF EXISTS group_membership_request_decision_state;

ALTER TABLE group_membership_requests
  ADD CONSTRAINT group_membership_request_decision_state CHECK (
    (status = 'pending' AND decided_at IS NULL AND decided_by IS NULL) OR
    (status <> 'pending' AND decided_at IS NOT NULL)
  );
