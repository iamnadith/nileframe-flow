ALTER TABLE dispatches ADD COLUMN purpose text NOT NULL DEFAULT 'transfer'
  CHECK (purpose IN ('transfer','browse'));
ALTER TABLE worker_credentials ADD COLUMN purpose text NOT NULL DEFAULT 'transfer'
  CHECK (purpose IN ('transfer','browse'));
ALTER TABLE worker_credentials ADD COLUMN last_seen bigint NOT NULL DEFAULT 0;
ALTER TABLE worker_credentials ADD COLUMN last_activity bigint NOT NULL DEFAULT 0;
ALTER TABLE pool_lock ADD COLUMN maintained_at bigint NOT NULL DEFAULT 0;
ALTER TABLE metadata_tasks ADD COLUMN run_id text;
ALTER TABLE source_pages ADD COLUMN run_id text;
ALTER TABLE watchers ADD COLUMN scan_run_id text;
CREATE INDEX dispatches_purpose_active ON dispatches(purpose,state,updated_at);
CREATE TABLE browse_runtime (
  id integer PRIMARY KEY CHECK(id=1),
  last_activity bigint NOT NULL DEFAULT 0,
  active_until bigint NOT NULL DEFAULT 0
);
INSERT INTO browse_runtime(id) VALUES(1);
ALTER TABLE browse_runtime ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON browse_runtime FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS(SELECT FROM pg_roles WHERE rolname='anon') THEN
    REVOKE ALL ON browse_runtime FROM anon;
  END IF;
  IF EXISTS(SELECT FROM pg_roles WHERE rolname='authenticated') THEN
    REVOKE ALL ON browse_runtime FROM authenticated;
  END IF;
END $$;
