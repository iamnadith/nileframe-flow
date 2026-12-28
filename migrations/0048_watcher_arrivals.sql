-- One ordered page per opted-in target. A discovery can qualify as a new
-- undated arrival only in the scan that first observed it.
ALTER TABLE watcher_configuration_targets ADD COLUMN first_page_urls jsonb;
ALTER TABLE discoveries ADD COLUMN undated_scan text;
CREATE INDEX discoveries_recent ON discoveries(watcher_id,first_seen DESC,source_url);

CREATE FUNCTION flow_reset_arrival_baselines() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE watcher_configuration_targets SET first_page_urls=NULL
    WHERE configuration_id=NEW.id AND first_page_urls IS NOT NULL
      AND (active=0 OR (OLD.settings->>'undatedArrivals') IS DISTINCT FROM (NEW.settings->>'undatedArrivals'));
  RETURN NEW;
END $$;
CREATE TRIGGER reset_arrival_baselines AFTER UPDATE OF settings ON watcher_configurations
  FOR EACH ROW EXECUTE FUNCTION flow_reset_arrival_baselines();
