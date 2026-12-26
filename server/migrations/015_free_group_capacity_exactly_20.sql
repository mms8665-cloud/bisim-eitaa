-- The initial release is free-only: every group has exactly 20 member slots.
-- Normalize any pre-existing rows before enforcing the database invariant.
UPDATE groups
SET max_members = 20
WHERE max_members <> 20;

ALTER TABLE groups
  DROP CONSTRAINT IF EXISTS groups_max_members_check;

ALTER TABLE groups
  DROP CONSTRAINT IF EXISTS groups_max_members_exactly_20;

ALTER TABLE groups
  ADD CONSTRAINT groups_max_members_exactly_20
  CHECK (max_members = 20);
