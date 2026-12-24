-- One-time metadata-only recovery for a completed file whose old attempt
-- budget was exhausted before the corrected reference could synchronize.
UPDATE jobs SET status='queued',attempts=0,error=NULL,
available_at=extract(epoch FROM now())::bigint,updated_at=extract(epoch FROM now())::bigint
WHERE status='failed' AND stage='completed' AND error='metadata_sync_pending'
AND media_id IS NOT NULL AND metadata_revision IS NOT NULL
AND length(sha256)=64 AND object_key IS NOT NULL
AND metadata_version>metadata_synced_version
AND metadata::jsonb->>'referenceOnly'='true'
AND metadata::jsonb->'projectData'->'sourceReference'->>'repair'='dm-routing-prefix';
