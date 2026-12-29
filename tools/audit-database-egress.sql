-- Aggregate diagnostics only. No titles, source URLs, credentials or raw SQL.
-- Sample the next eligible batches. Sizes are logical payload bytes, not billing counters.
BEGIN READ ONLY;
SET LOCAL statement_timeout = '10s';
WITH settled AS (
  SELECT j.id, t.created_at, octet_length(j.metadata) AS saved
  FROM metadata_tasks t JOIN jobs j ON j.id=t.job_id
  WHERE t.status IN ('approved','scoped_approved') AND t.claim_hash IS NULL AND coalesce(t.lease_until,0)=0
    AND j.status='completed' AND j.panel_deleted_at=0 AND j.media_id IS NOT NULL
    AND j.metadata_status IN ('synced','partial') AND j.metadata_version=j.metadata_synced_version
    AND (t.language_checked_version IS DISTINCT FROM j.metadata_version OR t.cast_checked_version IS DISTINCT FROM j.metadata_version)
  ORDER BY t.created_at,t.id LIMIT 5
), evidence AS (
  SELECT s.id,s.saved,coalesce(sum(c.bytes),0) AS candidate
  FROM settled s LEFT JOIN LATERAL (
    SELECT octet_length(data)+octet_length(provenance) AS bytes FROM metadata_candidates
    WHERE job_id=s.id AND created_at>=s.created_at AND created_at=(
      SELECT max(created_at) FROM metadata_candidates WHERE job_id=s.id AND created_at>=s.created_at)
    ORDER BY id LIMIT 2
  ) c ON true GROUP BY s.id,s.saved
), tags AS (
  SELECT octet_length(j.metadata) AS bytes FROM jobs j
  WHERE j.panel_deleted_at=0 AND j.media_id IS NOT NULL AND j.metadata_version>0
    AND j.metadata_status IN ('approved','synced','partial') AND j.status NOT IN ('cancelled','cancel_requested','paused','pause_requested')
    AND NOT EXISTS(SELECT 1 FROM metadata_tasks t WHERE t.job_id=j.id AND t.status IN ('running','queued','scoped_running','scoped_queued','review','scoped_review'))
    AND j.tags_checked_version IS DISTINCT FROM j.metadata_version
  ORDER BY j.metadata_tag_checked_at,j.id LIMIT 5
), completed AS (
  SELECT octet_length(metadata) AS bytes FROM jobs
  WHERE panel_deleted_at=0 AND status='completed' AND media_id IS NOT NULL AND stage='completed'
    AND processing_checked_at<=extract(epoch FROM now())-3600
  ORDER BY processing_checked_at,id LIMIT 8
)
SELECT (SELECT auto_fetch_new FROM metadata_preferences WHERE id=1) AS automatic_metadata,
       (SELECT count(*) FROM settled) AS settled_sample,
       coalesce((SELECT sum(saved) FROM evidence),0) AS saved_bytes_per_repair_pass,
       coalesce((SELECT sum(candidate) FROM evidence),0) AS potential_evidence_bytes_per_pass,
       coalesce((SELECT sum(bytes) FROM tags),0) AS tag_scan_metadata_bytes,
       coalesce((SELECT sum(bytes) FROM completed),0) AS completed_metadata_bytes_avoided;
COMMIT;

-- Optional separate query if pg_stat_statements is enabled and readable.
-- These counters cover the database statistics window, not necessarily the billing period.
-- SELECT queryid,calls,rows FROM pg_stat_statements
-- WHERE dbid=(SELECT oid FROM pg_database WHERE datname=current_database())
-- AND (query ILIKE '%checked_version IS DISTINCT FROM%' OR query ILIKE '%ORDER BY j.metadata_tag_checked_at%'
--   OR query ILIKE '%UPDATE jobs SET processing_checked_at%' OR query ILIKE '%FROM metadata_candidates%')
-- ORDER BY calls DESC LIMIT 25;
