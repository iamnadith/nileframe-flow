-- Private queue states keep old backends/workers from claiming scoped work
-- during rolling deployment. Invalidate outstanding unsupported scope claims.
UPDATE metadata_tasks SET status=CASE WHEN status='running' THEN 'scoped_queued' ELSE 'scoped_'||status END,claim_hash=NULL,account_id=NULL,
  lease_until=NULL,run_id=NULL
WHERE provider_scope IS NOT NULL AND status IN ('queued','running','approved','review','no_match','lookup_failed');

UPDATE metadata_tasks SET provider_scope=NULL WHERE status='not_requested';
ALTER TABLE metadata_tasks ADD CONSTRAINT metadata_tasks_scope_state_check CHECK(
  (provider_scope IS NULL AND status NOT LIKE 'scoped\_%' ESCAPE '\') OR
  (provider_scope IS NOT NULL AND status IN ('scoped_queued','scoped_running','scoped_approved','scoped_review','scoped_no_match','scoped_lookup_failed'))
);

-- One-time repair of the Jav321 generation consumed before capability fencing.
-- Actual Jav321 attempts (including a real 404) are not automatically renewed.
DO $$
DECLARE item record; data jsonb; errors jsonb;
BEGIN
  IF NOT EXISTS(SELECT 1 FROM metadata_preferences WHERE id=1 AND auto_fetch_new=1) THEN RETURN; END IF;
  FOR item IN SELECT t.id,t.error,j.metadata,j.reference_code FROM metadata_tasks t JOIN jobs j ON j.id=t.job_id
    WHERE t.provider_scope='jav321' AND t.require_review=0 AND t.status IN ('scoped_approved','scoped_lookup_failed','scoped_no_match')
      AND j.panel_deleted_at=0 AND j.media_id IS NOT NULL AND j.metadata_version>0
      AND j.status NOT IN ('cancelled','cancel_requested','paused','pause_requested')
      AND j.metadata_status IN ('approved','synced','partial')
  LOOP
    BEGIN data:=item.metadata::jsonb; EXCEPTION WHEN invalid_text_representation THEN CONTINUE; END;
    BEGIN errors:=coalesce(item.error,'[]')::jsonb; EXCEPTION WHEN invalid_text_representation THEN errors:='[]'::jsonb; END;
    IF EXISTS(SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(errors)='array' THEN errors ELSE '[]'::jsonb END) e WHERE e->>'provider'='jav321') THEN CONTINUE; END IF;
    IF jsonb_typeof(data)<>'object' OR data->>'automatic' IS DISTINCT FROM 'true' THEN CONTINUE; END IF;
    IF data#>>'{patch,referenceCode}' IS NOT NULL AND upper(data#>>'{patch,referenceCode}')<>upper(item.reference_code) THEN CONTINUE; END IF;
    IF jsonb_typeof(data#>'{projectData,providerData,jav321}')='object' OR jsonb_typeof(data#>'{projectData,originals,jav321}')='object'
      OR EXISTS(SELECT 1 FROM jsonb_each(CASE WHEN jsonb_typeof(data->'provenance')='object' THEN data->'provenance' ELSE '{}'::jsonb END) p WHERE p.value->>'provider'='jav321') THEN CONTINUE; END IF;
    UPDATE metadata_tasks SET status='scoped_queued',attempts=0,next_retry_at=0,error=NULL,
      claim_hash=NULL,account_id=NULL,lease_until=NULL,run_id=NULL,created_at=extract(epoch FROM now())::bigint
      WHERE id=item.id AND provider_scope='jav321' AND require_review=0 AND status IN ('scoped_approved','scoped_lookup_failed','scoped_no_match');
  END LOOP;
END $$;

-- Reset cannot erase a live scoped lookup while its lease is valid.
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
    OR EXISTS(SELECT 1 FROM metadata_tasks WHERE status IN ('running','scoped_running') AND lease_until>extract(epoch FROM now()))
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
