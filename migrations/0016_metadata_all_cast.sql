-- Refresh automatic metadata using all-gender release credit coverage.
-- Manual approvals and currently live metadata claims remain untouched.
INSERT INTO metadata_tasks(id,job_id,status,created_at)
SELECT gen_random_uuid()::text,j.id,'queued',extract(epoch FROM now())::bigint FROM jobs j
WHERE j.reference_code<>'' AND j.status<>'cancelled'
AND (j.metadata::jsonb->>'automatic'='true' OR j.metadata_version=0 OR j.metadata::jsonb->>'referenceOnly'='true')
AND coalesce(j.metadata::jsonb#>>'{projectData,presentation,formatVersion}','') NOT IN ('7')
ON CONFLICT(job_id) DO UPDATE SET status='queued',error=NULL,claim_hash=NULL,account_id=NULL,run_id=NULL,
lease_until=NULL,attempts=0,next_retry_at=0,created_at=excluded.created_at
WHERE metadata_tasks.status<>'running' OR coalesce(metadata_tasks.lease_until,0)<extract(epoch FROM now())::bigint;
