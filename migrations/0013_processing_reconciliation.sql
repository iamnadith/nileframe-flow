ALTER TABLE jobs ADD COLUMN IF NOT EXISTS processing_checked_at BIGINT NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS jobs_processing_refresh ON jobs(processing_checked_at) WHERE media_id IS NOT NULL AND status='queued';
