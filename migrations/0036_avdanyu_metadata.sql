-- New provider work stays in private states so older workers cannot claim it.
ALTER TABLE metadata_tasks DROP CONSTRAINT metadata_tasks_provider_scope_check;
ALTER TABLE metadata_tasks ADD CONSTRAINT metadata_tasks_provider_scope_check CHECK(provider_scope IS NULL OR provider_scope IN ('jav321','saved-text','avdanyu'));
ALTER TABLE jobs ADD COLUMN avdanyu_lookup_hash text;
ALTER TABLE jobs ADD COLUMN avdanyu_checked_at bigint NOT NULL DEFAULT 0;
