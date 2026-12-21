-- Refresh automatically managed records once for the complete-field pipeline.
-- Keep manual approvals, transfers and every asset/upload/media binding intact.
INSERT INTO metadata_tasks(id,job_id,status,created_at)
SELECT gen_random_uuid()::text,j.id,'queued',extract(epoch FROM now())::bigint
FROM jobs j
WHERE j.reference_code<>'' AND j.status<>'cancelled'
  AND (j.metadata::jsonb->>'automatic'='true' OR j.metadata_version=0 OR j.metadata::jsonb->>'referenceOnly'='true')
  AND coalesce(j.metadata::jsonb#>>'{projectData,presentation,formatVersion}','')<>'3'
ON CONFLICT(job_id) DO UPDATE SET status='queued',error=NULL,claim_hash=NULL,account_id=NULL,run_id=NULL,
  lease_until=NULL,attempts=0,next_retry_at=0,created_at=excluded.created_at;
