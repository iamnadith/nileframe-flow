-- The installation now requests automatic metadata collection and sync.
-- Later preference changes remain effective; this migration runs once.
ALTER TABLE metadata_preferences ALTER COLUMN auto_fetch_new SET DEFAULT 1;
INSERT INTO metadata_preferences(id,auto_fetch_new) VALUES(1,1)
ON CONFLICT(id) DO UPDATE SET auto_fetch_new=1;

-- Existing candidates are promoted separately; do not refetch their sources.
ALTER TABLE metadata_tasks ADD COLUMN auto_checked_at bigint NOT NULL DEFAULT 0;
UPDATE metadata_tasks SET require_review=0 WHERE status IN ('queued','review');
INSERT INTO metadata_tasks(id,job_id,created_at,require_review)
SELECT gen_random_uuid()::text,j.id,extract(epoch FROM now())::bigint,0
FROM jobs j WHERE j.panel_deleted_at=0 AND j.status NOT IN ('cancelled','cancel_requested')
AND (j.reference_code<>'' OR j.kind='download')
ON CONFLICT(job_id) DO UPDATE SET status='queued',require_review=0,error=NULL,next_retry_at=0,created_at=excluded.created_at
    WHERE metadata_tasks.status='not_requested' AND metadata_tasks.claim_hash IS NULL;

-- Workspace clear keeps the preference; factory reset uses the current default.
CREATE OR REPLACE FUNCTION flow_reset_workspace(reset_mode text, session_hash text, operator_hash text)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF reset_mode NOT IN ('workspace','factory') THEN RAISE EXCEPTION 'reset_invalid'; END IF;
  SET LOCAL lock_timeout='3s';
  LOCK TABLE pool_lock,accounts,worker_workflows,worker_credentials,dispatches,jobs,retired_media_audits,watchers,metadata_tasks,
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
  TRUNCATE retired_media_audits,library_asset_entities,library_assets,library_entity_aliases,library_entities,library_movies,
    events,metadata_candidates,metadata_tasks,discoveries,jobs,watchers,source_pages,
    worker_workflows,worker_credentials,dispatches,oauth_states,github_states RESTART IDENTITY;
  DELETE FROM flow_operations;
  UPDATE browse_runtime SET last_activity=0,active_until=0 WHERE id=1;
  UPDATE pool_lock SET key=NULL,expires_at=NULL,maintained_at=0 WHERE id=1;
  IF reset_mode='factory' THEN
    UPDATE metadata_preferences SET auto_fetch_new=1 WHERE id=1;
    TRUNCATE panel_group_mappings,panels,connections,accounts,settings,sessions,flow_operator,flow_login_limit,
      library_asset_entities,library_assets,library_entity_aliases,library_entities,library_movies,
      events,metadata_candidates,metadata_tasks,discoveries,jobs,watchers,source_pages,
      worker_workflows,worker_credentials,dispatches,oauth_states,github_states RESTART IDENTITY;
  END IF;
END $$;
REVOKE ALL ON FUNCTION flow_reset_workspace(text,text,text) FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS(SELECT FROM pg_roles WHERE rolname='anon') THEN REVOKE ALL ON FUNCTION flow_reset_workspace(text,text,text) FROM anon; END IF;
  IF EXISTS(SELECT FROM pg_roles WHERE rolname='authenticated') THEN REVOKE ALL ON FUNCTION flow_reset_workspace(text,text,text) FROM authenticated; END IF;
END $$;
