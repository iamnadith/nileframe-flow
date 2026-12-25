ALTER TABLE metadata_tasks ADD COLUMN provider_scope text CHECK(provider_scope IS NULL OR provider_scope='jav321');

-- A newly supported source is a new, finite lookup generation, not a periodic
-- refresh. Never interrupt a current lookup/review or an explicit opt-out.
DO $$
DECLARE item record; data jsonb; needs_lookup boolean; field text; current_value jsonb;
BEGIN
  IF NOT EXISTS(SELECT 1 FROM metadata_preferences WHERE id=1 AND auto_fetch_new=1) THEN RETURN; END IF;
  FOR item IN SELECT j.id,j.metadata,j.reference_code FROM jobs j LEFT JOIN metadata_tasks t ON t.job_id=j.id
    WHERE j.panel_deleted_at=0 AND j.media_id IS NOT NULL AND j.metadata_version>0 AND j.reference_code<>''
      AND j.status NOT IN ('cancelled','cancel_requested','paused','pause_requested')
      AND j.metadata_status IN ('approved','synced','partial')
      AND (t.id IS NULL OR t.status IN ('approved','no_match','lookup_failed'))
  LOOP
    BEGIN data:=item.metadata::jsonb; EXCEPTION WHEN invalid_text_representation THEN CONTINUE; END;
    IF jsonb_typeof(data)<>'object' OR data#>'{projectData,providerData,jav321}' IS NOT NULL THEN CONTINUE; END IF;
    IF data#>>'{patch,referenceCode}' IS NOT NULL AND upper(data#>>'{patch,referenceCode}')<>upper(item.reference_code) THEN CONTINUE; END IF;
    needs_lookup:=false;
    FOREACH field IN ARRAY ARRAY['title','semanticDescription','performers','studio','tags'] LOOP
      current_value:=data->'patch'->field;
      IF current_value IS NULL OR current_value='null'::jsonb THEN needs_lookup:=true; END IF;
    END LOOP;
    FOREACH field IN ARRAY ARRAY['director','series','label'] LOOP
      current_value:=data->'projectData'->field;
      IF current_value IS NULL OR current_value='null'::jsonb THEN needs_lookup:=true; END IF;
    END LOOP;
    IF coalesce(data#>>'{provenance,title,provider}','manual')<>'manual'
      AND coalesce(data#>>'{patch,title}','') ~ '(\*{2,}|●{2,}|■{2,}|\[(censored|redacted)\])' THEN needs_lookup:=true; END IF;
    IF NOT needs_lookup THEN CONTINUE; END IF;
    INSERT INTO metadata_tasks(id,job_id,status,require_review,attempts,next_retry_at,created_at,provider_scope)
      VALUES(gen_random_uuid()::text,item.id,'queued',0,0,0,extract(epoch FROM now())::bigint,'jav321')
      ON CONFLICT(job_id) DO UPDATE SET status='queued',require_review=0,attempts=0,next_retry_at=0,
        claim_hash=NULL,account_id=NULL,lease_until=NULL,run_id=NULL,error=NULL,created_at=excluded.created_at,provider_scope='jav321'
      WHERE metadata_tasks.status IN ('approved','no_match','lookup_failed');
  END LOOP;
END $$;
