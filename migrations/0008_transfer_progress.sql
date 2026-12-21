ALTER TABLE jobs ADD COLUMN uploaded_bytes bigint NOT NULL DEFAULT 0;
UPDATE jobs SET uploaded_bytes=coalesce(total_bytes,0)
WHERE stage IN ('uploaded','registering','registered','processing','completed');
ALTER TABLE jobs ADD CONSTRAINT jobs_uploaded_bytes_bounds
  CHECK(uploaded_bytes>=0 AND (total_bytes IS NULL OR uploaded_bytes<=total_bytes));
