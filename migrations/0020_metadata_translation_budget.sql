-- Retry automatic descriptions left untranslated by the exhausted lookup budget.
-- Existing media, manual approvals and live worker claims remain untouched.
INSERT INTO metadata_tasks(id,job_id,status,created_at)
SELECT gen_random_uuid()::text,j.id,'queued',extract(epoch FROM now())::bigint FROM jobs j
WHERE j.reference_code<>'' AND j.status<>'cancelled' AND j.metadata::jsonb->>'automatic'='true'
AND j.metadata::jsonb#>>'{projectData,presentation,formatVersion}'='7'
AND (j.metadata::jsonb#>'{projectData,presentation,untranslatedFields}' @> '["semanticDescription"]'::jsonb
  OR j.metadata::jsonb#>'{projectData,translationPending}' @> '["semanticDescription"]'::jsonb)
ON CONFLICT(job_id) DO UPDATE SET status='queued',error=NULL,claim_hash=NULL,account_id=NULL,run_id=NULL,
lease_until=NULL,attempts=0,next_retry_at=0,created_at=excluded.created_at
WHERE metadata_tasks.status<>'running' OR coalesce(metadata_tasks.lease_until,0)<extract(epoch FROM now())::bigint;
