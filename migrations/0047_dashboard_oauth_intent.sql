-- Bind the requested permission and the existing client to this one-time
-- authorization. Never take the escalation decision from callback parameters.
ALTER TABLE oauth_states
  ADD COLUMN IF NOT EXISTS media_delete boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS expected_client text,
  ADD COLUMN IF NOT EXISTS instance_id text;
