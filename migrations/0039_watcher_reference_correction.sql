-- Repair only parser omissions in settled, untouched watcher records. Require
-- agreement of the full source route and leading title token. Do not refetch.
WITH eligible AS (
  SELECT j.id, j.reference_code AS previous, upper(replace(split_part(j.title,' ',1),'_','-')) AS code
  FROM jobs j JOIN metadata_tasks t ON t.job_id=j.id
  WHERE j.kind='download' AND j.watcher_id IS NOT NULL AND j.status='completed' AND j.stage='completed'
    AND j.media_id IS NOT NULL AND j.panel_deleted_at=0 AND j.metadata_revision IS NOT NULL
    AND j.metadata_version=0 AND j.metadata::jsonb='{}'::jsonb AND j.claim_hash IS NULL
    AND t.status='lookup_failed' AND t.require_review=0 AND t.provider_scope IS NULL
    AND t.claim_hash IS NULL AND t.next_retry_at=0
    AND NOT EXISTS(SELECT 1 FROM metadata_candidates c WHERE c.job_id=j.id)
    AND j.source_url ~ '^https://(www\.)?missav\.(ai|ws|live)/[a-z0-9_-]+/?$'
    AND lower(split_part(j.title,' ',1))=split_part(j.source_url,'/',4)
    AND ((j.reference_code='' AND j.title ~ '^C-[0-9]{4} ')
      OR (j.title ~ '^(MUSUME-[0-9]{6}_[0-9]{2}|PACOPACOMAMA-[0-9]{6}_[0-9]{3}) '
          AND j.reference_code=split_part(j.title,'_',1)))
  FOR UPDATE OF t,j
), changed AS (
  UPDATE jobs j SET reference_code=e.code,metadata_version=1,metadata_receipt=NULL,
    metadata=jsonb_build_object('requestId',gen_random_uuid()::text,'referenceOnly',true,
      'projectData',jsonb_build_object('sourceReference',jsonb_build_object('referenceCode',e.code,
      'evidence',jsonb_build_array('source-route.missav','watcher-title'))))::text,
    status='queued',attempts=0,available_at=0,updated_at=extract(epoch FROM now())::bigint
  FROM eligible e WHERE j.id=e.id AND j.metadata_version=0 AND j.reference_code=e.previous
  RETURNING j.id,e.previous,e.code,j.updated_at
)
INSERT INTO events(job_id,kind,data,dedupe,created_at)
SELECT id,'watcher_reference_corrected',jsonb_build_object('previous',previous,'referenceCode',code)::text,
  'watcher-reference-39:'||id,updated_at FROM changed;
