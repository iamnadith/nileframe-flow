-- Explicit deletions retain their exact identity independently of active jobs.
CREATE TABLE transfer_deletion_requests (
  request_id text PRIMARY KEY,
  job_id text NOT NULL UNIQUE,
  mode text NOT NULL CHECK(mode IN ('recordsOnly','panelAndRecords')),
  state text NOT NULL CHECK(state IN ('pending','completed','failed')),
  binding jsonb NOT NULL,
  remote_binding jsonb,
  receipt jsonb,
  error text,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL
);
ALTER TABLE transfer_deletion_requests ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON transfer_deletion_requests FROM PUBLIC;

CREATE FUNCTION flow_archive_deleted_transfer(target text,stamp bigint,reason text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE movie text; entities text[];
BEGIN
  SELECT reference_code INTO movie FROM jobs WHERE id=target FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  SELECT array_agg(l.entity_id) INTO entities FROM library_asset_entities l JOIN library_assets a USING(asset_id) WHERE a.job_id=target;
  INSERT INTO retired_media_audits(job_id,asset_id,panel_id,media_id,retired_at,audit)
    SELECT j.id,j.asset_id,j.panel_id,coalesce(j.media_id,''),stamp,jsonb_build_object(
      'reason',reason,'job',to_jsonb(j)-'claim_hash','events',coalesce((SELECT jsonb_agg(to_jsonb(e)-'job_id' ORDER BY e.id) FROM events e WHERE e.job_id=j.id),'[]'::jsonb),
      'candidates',coalesce((SELECT jsonb_agg(to_jsonb(c)-'job_id') FROM metadata_candidates c WHERE c.job_id=j.id),'[]'::jsonb),
      'configurations',coalesce((SELECT jsonb_agg(configuration_id) FROM transfer_configuration_jobs WHERE job_id=j.id),'[]'::jsonb))
    FROM jobs j WHERE j.id=target ON CONFLICT(job_id) DO NOTHING;
  DELETE FROM events WHERE job_id=target;
  DELETE FROM metadata_candidates WHERE job_id=target;
  DELETE FROM metadata_tasks WHERE job_id=target;
  DELETE FROM jobs WHERE id=target;
  DELETE FROM library_movies WHERE reference_code=movie AND NOT EXISTS(SELECT 1 FROM library_assets WHERE reference_code=movie);
  DELETE FROM library_entities e WHERE id=ANY(entities) AND NOT EXISTS(SELECT 1 FROM library_asset_entities WHERE entity_id=e.id);
END $$;

CREATE FUNCTION flow_begin_transfer_deletion(target text,request text,deletion_mode text,expected jsonb,stamp bigint) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE j jobs%ROWTYPE; existing transfer_deletion_requests%ROWTYPE;
BEGIN
  -- Metadata claims lock their task first; serialize against that same row.
  PERFORM id FROM metadata_tasks WHERE job_id=target FOR UPDATE;
  SELECT * INTO j FROM jobs WHERE id=target FOR UPDATE;
  SELECT * INTO existing FROM transfer_deletion_requests WHERE job_id=target;
  IF FOUND THEN
    IF existing.request_id<>request OR existing.mode<>deletion_mode THEN RAISE EXCEPTION 'A deletion already exists for this file.' USING ERRCODE='P0001'; END IF;
    RETURN to_jsonb(existing);
  END IF;
  IF j.id IS NULL THEN RAISE EXCEPTION 'This file no longer exists.' USING ERRCODE='P0001'; END IF;
  IF j.status IN ('running','pause_requested','cancel_requested','manual_upload') OR (j.claim_hash IS NOT NULL AND j.status NOT IN ('completed','failed','paused','cancelled')) OR EXISTS(SELECT 1 FROM metadata_tasks WHERE job_id=target AND status IN ('running','scoped_running')) THEN
    RAISE EXCEPTION 'Stop this file and wait for its workers to finish before deleting.' USING ERRCODE='P0001';
  END IF;
  IF deletion_mode NOT IN ('recordsOnly','panelAndRecords') THEN RAISE EXCEPTION 'Invalid deletion mode.'; END IF;
  IF expected IS DISTINCT FROM jsonb_build_object('assetId',j.asset_id,'workId',j.id,'uploadId',j.upload_id,'mediaId',j.media_id,'generation',j.generation,'declaredSha256',j.sha256,'objectKey',j.object_key,'panelId',j.panel_id) THEN
    RAISE EXCEPTION 'The file identity changed. Refresh before deleting.' USING ERRCODE='P0001';
  END IF;
  IF deletion_mode='panelAndRecords' AND (j.media_id IS NULL OR j.sha256 IS NULL OR j.object_key IS NULL) THEN RAISE EXCEPTION 'This file has no exact registered Panel identity.' USING ERRCODE='P0001'; END IF;
  UPDATE jobs SET status='paused',updated_at=stamp WHERE id=target;
  INSERT INTO transfer_deletion_requests(request_id,job_id,mode,state,binding,created_at,updated_at) VALUES(request,target,deletion_mode,'pending',expected,stamp,stamp);
  IF deletion_mode='recordsOnly' THEN
    PERFORM flow_archive_deleted_transfer(target,stamp,'flow_records_deleted');
    UPDATE transfer_deletion_requests SET state='completed' WHERE request_id=request;
  END IF;
  RETURN (SELECT to_jsonb(d) FROM transfer_deletion_requests d WHERE request_id=request);
END $$;

-- Fence all writers, including retries and metadata review claims, while the
-- remote deletion may have been accepted. No expired lease is treated as proof.
CREATE FUNCTION flow_guard_deleting_transfer() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME='jobs' THEN
    IF EXISTS(SELECT 1 FROM transfer_deletion_requests WHERE job_id=OLD.id AND state<>'completed') THEN RAISE EXCEPTION 'This file has an unresolved deletion.' USING ERRCODE='P0001'; END IF;
  ELSIF NEW.claim_hash IS NOT NULL THEN
    PERFORM id FROM jobs WHERE id=NEW.job_id FOR SHARE;
    IF EXISTS(SELECT 1 FROM transfer_deletion_requests WHERE job_id=NEW.job_id AND state<>'completed') THEN
      RAISE EXCEPTION 'This file has an unresolved deletion.' USING ERRCODE='P0001';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER flow_deletion_job_fence BEFORE UPDATE ON jobs FOR EACH ROW EXECUTE FUNCTION flow_guard_deleting_transfer();
CREATE TRIGGER flow_deletion_metadata_fence BEFORE INSERT OR UPDATE ON metadata_tasks FOR EACH ROW EXECUTE FUNCTION flow_guard_deleting_transfer();

CREATE FUNCTION flow_finish_transfer_deletion(request text,terminal_receipt jsonb,stamp bigint) RETURNS void LANGUAGE plpgsql AS $$
DECLARE d transfer_deletion_requests%ROWTYPE; j jobs%ROWTYPE;
BEGIN
  SELECT * INTO d FROM transfer_deletion_requests WHERE request_id=request FOR UPDATE;
  IF NOT FOUND OR d.state='completed' THEN RETURN; END IF;
  SELECT * INTO j FROM jobs WHERE id=d.job_id FOR UPDATE;
  IF j.id IS NULL OR d.binding IS DISTINCT FROM jsonb_build_object('assetId',j.asset_id,'workId',j.id,'uploadId',j.upload_id,'mediaId',j.media_id,'generation',j.generation,'declaredSha256',j.sha256,'objectKey',j.object_key,'panelId',j.panel_id) THEN
    RAISE EXCEPTION 'The file identity changed during deletion.' USING ERRCODE='P0001';
  END IF;
  UPDATE transfer_deletion_requests SET state='completed',receipt=terminal_receipt,error=NULL,updated_at=stamp WHERE request_id=request;
  PERFORM flow_archive_deleted_transfer(d.job_id,stamp,'panel_and_flow_deleted');
END $$;
REVOKE ALL ON FUNCTION flow_archive_deleted_transfer(text,bigint,text),flow_begin_transfer_deletion(text,text,text,jsonb,bigint),flow_finish_transfer_deletion(text,jsonb,bigint),flow_guard_deleting_transfer() FROM PUBLIC;
DO $$ DECLARE role_name text; definition text; BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon','authenticated'] LOOP
    IF EXISTS(SELECT FROM pg_roles WHERE rolname=role_name) THEN EXECUTE format('REVOKE ALL ON transfer_deletion_requests FROM %I',role_name); END IF;
  END LOOP;
  SELECT pg_get_functiondef('flow_reset_workspace(text,text,text)'::regprocedure) INTO definition;
  definition:=replace(definition,'LOCK TABLE watcher_configurations,','LOCK TABLE transfer_deletion_requests,watcher_configurations,');
  definition:=replace(definition,'TRUNCATE watcher_configuration_targets,','TRUNCATE transfer_deletion_requests,watcher_configuration_targets,');
  EXECUTE definition;
END $$;
