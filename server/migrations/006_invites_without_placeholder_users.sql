-- Invitations target an external Eitaa identity and must not create placeholder user rows.
-- A real user row is created only after the account completes verified Eitaa sign-in.
ALTER TABLE group_invites
  DROP CONSTRAINT IF EXISTS group_invites_invited_eitaa_user_id_fkey;
