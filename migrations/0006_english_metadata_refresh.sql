-- Queue legacy automatic lookups once when the English provider pipeline is
-- deployed. Manual approvals and the exact asset/upload/media IDs stay intact.
ALTER TABLE metadata_tasks ADD COLUMN attempts bigint NOT NULL DEFAULT 0;
ALTER TABLE metadata_tasks ADD COLUMN next_retry_at bigint NOT NULL DEFAULT 0;
INSERT INTO metadata_tasks(id,job_id,status,created_at)
SELECT gen_random_uuid()::text,j.id,'queued',extract(epoch FROM now())::bigint
FROM jobs j
WHERE j.reference_code<>'' AND j.status<>'cancelled'
  AND (j.metadata::jsonb->>'automatic'='true' OR j.metadata_version=0 OR j.metadata::jsonb->>'referenceOnly'='true')
  AND coalesce(j.metadata::jsonb#>>'{projectData,presentation,formatVersion}','')<>'2'
ON CONFLICT(job_id) DO UPDATE SET status='queued',error=NULL,claim_hash=NULL,account_id=NULL,lease_until=NULL,attempts=0,next_retry_at=0,created_at=excluded.created_at;
