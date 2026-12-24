-- Honor the existing automatic-new preference once for records the old
-- code-required scheduler missed. Never requeue completed/reviewed lookups.
INSERT INTO metadata_tasks(id,job_id,created_at,status,require_review)
SELECT gen_random_uuid()::text,j.id,extract(epoch FROM now())::bigint,'queued',0
FROM jobs j WHERE j.panel_deleted_at=0 AND j.status NOT IN ('cancelled','cancel_requested')
AND (j.reference_code<>'' OR j.kind='download')
AND EXISTS(SELECT 1 FROM metadata_preferences WHERE id=1 AND auto_fetch_new=1)
ON CONFLICT(job_id) DO UPDATE SET status='queued',created_at=excluded.created_at,error=NULL,next_retry_at=0
WHERE metadata_tasks.status='not_requested' AND metadata_tasks.claim_hash IS NULL;
