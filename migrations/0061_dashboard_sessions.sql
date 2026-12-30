-- Both null means a local operator. A missing or disabled connection must
-- never promote a Dashboard session to operator, even during workspace reset.
ALTER TABLE sessions
  ADD COLUMN IF NOT EXISTS dashboard_connection text,
  ADD COLUMN IF NOT EXISTS dashboard_grant text;
ALTER TABLE sessions ADD CONSTRAINT sessions_identity_pair
  CHECK ((dashboard_connection IS NULL) = (dashboard_grant IS NULL));
CREATE INDEX IF NOT EXISTS sessions_dashboard_connection ON sessions(dashboard_connection)
  WHERE dashboard_connection IS NOT NULL;

ALTER TABLE connections
  ADD COLUMN IF NOT EXISTS flow_grant_id text,
  ADD COLUMN IF NOT EXISTS flow_client_id text,
  ADD COLUMN IF NOT EXISTS flow_catalog_hash text;
ALTER TABLE oauth_states ADD COLUMN IF NOT EXISTS sign_in boolean NOT NULL DEFAULT false;
