ALTER TABLE metadata_tasks DROP CONSTRAINT metadata_tasks_provider_scope_check;
ALTER TABLE metadata_tasks ADD CONSTRAINT metadata_tasks_provider_scope_check CHECK(provider_scope IS NULL OR provider_scope IN ('jav321','saved-text','avdanyu','release-cohort'));
ALTER TABLE metadata_tasks ADD COLUMN cohort_snapshot text;
ALTER TABLE jobs ADD COLUMN cohort_lookup_hash text;
ALTER TABLE jobs ADD COLUMN cohort_checked_at bigint NOT NULL DEFAULT 0;
-- Deliberately excluded from claims, source hints and Panel metadata payloads.
ALTER TABLE jobs ADD COLUMN cohort_repair_audit text;
