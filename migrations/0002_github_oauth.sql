CREATE TABLE github_states (
  hash TEXT PRIMARY KEY, session_hash TEXT NOT NULL, verifier TEXT NOT NULL,
  expires_at BIGINT NOT NULL
);
ALTER TABLE accounts ADD COLUMN github_id TEXT UNIQUE;
ALTER TABLE accounts ADD COLUMN workflow_sha TEXT;
ALTER TABLE accounts ADD COLUMN visibility TEXT NOT NULL DEFAULT 'private';
ALTER TABLE accounts ADD COLUMN sync_until BIGINT;
ALTER TABLE accounts ADD COLUMN sync_key TEXT;
ALTER TABLE accounts ADD COLUMN last_error TEXT;
ALTER TABLE accounts ADD COLUMN checked_at BIGINT;
ALTER TABLE accounts ADD COLUMN runs TEXT NOT NULL DEFAULT '[]';
ALTER TABLE accounts ADD CONSTRAINT worker_limit CHECK(max_workers BETWEEN 1 AND 5);
-- Old credentials cannot authorize OAuth sessions. Preserve old repository IDs.
UPDATE accounts SET state='reconnect',enabled=0;
DELETE FROM worker_credentials;
UPDATE accounts SET token='';
CREATE UNIQUE INDEX worker_repository ON accounts(repository_id);
CREATE INDEX outstanding_dispatches ON dispatches(state,updated_at);
CREATE TABLE pool_lock (id INTEGER PRIMARY KEY, key TEXT, expires_at BIGINT);
INSERT INTO pool_lock(id) VALUES(1);
-- Keep the Supabase Data API out of this server-only schema. Flow runs as table owner.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['accounts','github_states','settings','sessions','oauth_states','connections','panels',
    'worker_credentials','watchers','jobs','events','dispatches','metadata_candidates','metadata_tasks','discoveries','pool_lock','flow_migrations']
  LOOP
    EXECUTE format('ALTER TABLE %I.%I ENABLE ROW LEVEL SECURITY',current_schema(),t);
    EXECUTE format('REVOKE ALL ON TABLE %I.%I FROM PUBLIC',current_schema(),t);
    IF EXISTS(SELECT FROM pg_roles WHERE rolname='anon') THEN
      EXECUTE format('REVOKE ALL ON TABLE %I.%I FROM anon',current_schema(),t);
    END IF;
    IF EXISTS(SELECT FROM pg_roles WHERE rolname='authenticated') THEN
      EXECUTE format('REVOKE ALL ON TABLE %I.%I FROM authenticated',current_schema(),t);
    END IF;
  END LOOP;
END $$;
