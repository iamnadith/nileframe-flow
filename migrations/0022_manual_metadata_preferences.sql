CREATE TABLE metadata_preferences (
  id BIGINT PRIMARY KEY CHECK(id=1),
  auto_fetch_new BIGINT NOT NULL DEFAULT 0 CHECK(auto_fetch_new IN (0,1))
);
INSERT INTO metadata_preferences(id,auto_fetch_new) VALUES(1,0);
ALTER TABLE metadata_preferences ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON metadata_preferences FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS(SELECT FROM pg_roles WHERE rolname='anon') THEN REVOKE ALL ON metadata_preferences FROM anon; END IF;
  IF EXISTS(SELECT FROM pg_roles WHERE rolname='authenticated') THEN REVOKE ALL ON metadata_preferences FROM authenticated; END IF;
END $$;

-- Keep the preference on workspace clear; factory reset restores manual mode.
CREATE OR REPLACE FUNCTION flow_reset_workspace(reset_mode text, session_hash text, operator_hash text)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF reset_mode NOT IN ('workspace','factory') THEN RAISE EXCEPTION 'reset_invalid'; END IF;
  SET LOCAL lock_timeout='3s';
  LOCK TABLE pool_lock,accounts,worker_credentials,dispatches,jobs,watchers,metadata_tasks,
    source_pages,events,metadata_candidates,discoveries,library_asset_entities,library_assets,
    library_entity_aliases,library_entities,library_movies,panels,connections,settings,
    sessions,flow_operator,flow_login_limit,oauth_states,github_states,panel_group_mappings,browse_runtime,flow_operations
    IN ACCESS EXCLUSIVE MODE;
  IF NOT EXISTS(SELECT 1 FROM sessions WHERE hash=session_hash AND expires_at>extract(epoch FROM now()))
    OR NOT EXISTS(SELECT 1 FROM flow_operator WHERE id=1 AND password_hash=operator_hash)
    THEN RAISE EXCEPTION 'reset_session_changed'; END IF;
  IF EXISTS(SELECT 1 FROM flow_operations WHERE expires_at>extract(epoch FROM now()))
    OR EXISTS(SELECT 1 FROM pool_lock WHERE key IS NOT NULL AND expires_at>extract(epoch FROM now()))
    OR EXISTS(SELECT 1 FROM dispatches WHERE state NOT IN ('completed','failed','cancelled','removed'))
    OR EXISTS(SELECT 1 FROM jobs WHERE status='manual_upload' OR
      (status IN ('running','cancel_requested','pause_requested') AND lease_until>extract(epoch FROM now())))
    OR EXISTS(SELECT 1 FROM metadata_tasks WHERE status='running' AND lease_until>extract(epoch FROM now()))
    OR EXISTS(SELECT 1 FROM source_pages WHERE status='running' AND lease_until>extract(epoch FROM now()))
    OR EXISTS(SELECT 1 FROM watchers WHERE scan_until>extract(epoch FROM now()))
    OR EXISTS(SELECT 1 FROM accounts WHERE sync_until>extract(epoch FROM now()))
    THEN RAISE EXCEPTION 'reset_busy'; END IF;
  TRUNCATE library_asset_entities,library_assets,library_entity_aliases,library_entities,library_movies,
    events,metadata_candidates,metadata_tasks,discoveries,jobs,watchers,source_pages,
    worker_credentials,dispatches,oauth_states,github_states RESTART IDENTITY;
  DELETE FROM flow_operations;
  UPDATE browse_runtime SET last_activity=0,active_until=0 WHERE id=1;
  UPDATE pool_lock SET key=NULL,expires_at=NULL,maintained_at=0 WHERE id=1;
  IF reset_mode='factory' THEN
    UPDATE metadata_preferences SET auto_fetch_new=0 WHERE id=1;
    TRUNCATE panel_group_mappings,panels,connections,accounts,settings,sessions,flow_operator,flow_login_limit,
      library_asset_entities,library_assets,library_entity_aliases,library_entities,library_movies,
      events,metadata_candidates,metadata_tasks,discoveries,jobs,watchers,source_pages,
      worker_credentials,dispatches,oauth_states,github_states RESTART IDENTITY;
  END IF;
END $$;
REVOKE ALL ON FUNCTION flow_reset_workspace(text,text,text) FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS(SELECT FROM pg_roles WHERE rolname='anon') THEN REVOKE ALL ON FUNCTION flow_reset_workspace(text,text,text) FROM anon; END IF;
  IF EXISTS(SELECT FROM pg_roles WHERE rolname='authenticated') THEN REVOKE ALL ON FUNCTION flow_reset_workspace(text,text,text) FROM authenticated; END IF;
END $$;
