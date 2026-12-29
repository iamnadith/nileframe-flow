-- Independent cursors avoid reloading the same JSON evidence every minute.
ALTER TABLE metadata_tasks
  ADD COLUMN language_checked_version bigint,
  ADD COLUMN cast_checked_version bigint,
  ADD COLUMN review_checked_version bigint;
ALTER TABLE jobs ADD COLUMN tags_checked_version bigint;

-- A new lookup can replace the evidence without changing the saved version.
CREATE FUNCTION flow_reset_metadata_scans() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.language_checked_version := NULL;
  NEW.cast_checked_version := NULL;
  NEW.review_checked_version := NULL;
  RETURN NEW;
END;
$$;
CREATE TRIGGER flow_metadata_scan_reset
BEFORE UPDATE OF status,created_at,require_review,provider_scope ON metadata_tasks
FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status OR OLD.created_at IS DISTINCT FROM NEW.created_at
  OR OLD.require_review IS DISTINCT FROM NEW.require_review OR OLD.provider_scope IS DISTINCT FROM NEW.provider_scope)
EXECUTE FUNCTION flow_reset_metadata_scans();
