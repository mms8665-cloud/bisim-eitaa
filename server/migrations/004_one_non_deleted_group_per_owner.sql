-- Enforce one non-deleted free group per current owner.
-- Ownership transfer releases the former owner's slot and assigns the slot to the new owner.
ALTER TABLE groups
  DROP CONSTRAINT IF EXISTS groups_created_by_key;

CREATE UNIQUE INDEX IF NOT EXISTS groups_one_non_deleted_group_per_owner_idx
  ON groups (owner_id)
  WHERE status <> 'deleted';
