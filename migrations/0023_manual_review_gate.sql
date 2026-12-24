ALTER TABLE metadata_tasks ADD COLUMN require_review INTEGER NOT NULL DEFAULT 0 CHECK(require_review IN (0,1));
