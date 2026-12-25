ALTER TABLE jobs
  ADD COLUMN IF NOT EXISTS segments_done integer,
  ADD COLUMN IF NOT EXISTS segments_total integer;
