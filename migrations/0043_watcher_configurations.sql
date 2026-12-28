CREATE TABLE watcher_configurations (
  id text PRIMARY KEY, name text NOT NULL, settings jsonb NOT NULL,
  revision bigint NOT NULL DEFAULT 1 CHECK(revision>0), enabled bigint NOT NULL DEFAULT 0 CHECK(enabled IN (0,1)),
  created_at bigint NOT NULL, updated_at bigint NOT NULL
);
CREATE TABLE watcher_configuration_targets (
  configuration_id text NOT NULL REFERENCES watcher_configurations(id) ON DELETE CASCADE,
  watcher_id text PRIMARY KEY REFERENCES watchers(id), active bigint NOT NULL DEFAULT 1 CHECK(active IN (0,1))
);
CREATE INDEX watcher_configuration_targets_configuration ON watcher_configuration_targets(configuration_id,active);
ALTER TABLE watchers ADD COLUMN quality text NOT NULL DEFAULT 'highest';

-- Every write locks the configuration and then its existing child rows. Worker
-- scan claims lock those same child rows, so an edit cannot cross an active scan.
CREATE FUNCTION flow_save_watcher_configuration(config_id text, expected_revision bigint, config_settings jsonb,
  target_rows jsonb, adopted_id text, stamp bigint) RETURNS bigint LANGUAGE plpgsql AS $$
DECLARE cfg watcher_configurations; child watchers; target jsonb; owner_id text; child_id text; result_revision bigint;
BEGIN
  IF expected_revision IS NULL THEN
    INSERT INTO watcher_configurations(id,name,settings,created_at,updated_at)
      VALUES(config_id,config_settings->>'name',config_settings,stamp,stamp) RETURNING * INTO cfg;
  ELSE
    SELECT * INTO cfg FROM watcher_configurations WHERE id=config_id FOR UPDATE;
    IF NOT FOUND OR cfg.revision<>expected_revision THEN RAISE EXCEPTION 'watcher_configuration_changed' USING ERRCODE='P0001'; END IF;
  END IF;
  PERFORM w.id FROM watchers w JOIN watcher_configuration_targets t ON t.watcher_id=w.id
    WHERE t.configuration_id=config_id ORDER BY w.id FOR UPDATE OF w;
  IF EXISTS(SELECT 1 FROM watchers w JOIN watcher_configuration_targets t ON t.watcher_id=w.id
    WHERE t.configuration_id=config_id AND w.scan_until>=stamp) THEN
    RAISE EXCEPTION 'watcher_scan_active' USING ERRCODE='P0001';
  END IF;
  IF NOT EXISTS(SELECT 1 FROM panels WHERE id=config_settings->>'panelId' AND enabled=1 FOR SHARE) THEN
    RAISE EXCEPTION 'watcher_panel_unavailable' USING ERRCODE='P0001';
  END IF;
  -- Lock preset rows against deletion/reassignment while children are updated.
  PERFORM p.id FROM metadata_mapping_profiles p JOIN jsonb_array_elements(config_settings->'sites') s
    ON p.id=s->>'metadataMappingId' WHERE p.panel_id=config_settings->>'panelId' ORDER BY p.id FOR SHARE OF p;
  IF (SELECT count(*) FROM metadata_mapping_profiles p JOIN jsonb_array_elements(config_settings->'sites') s
    ON p.id=s->>'metadataMappingId' WHERE p.panel_id=config_settings->>'panelId')<>jsonb_array_length(config_settings->'sites') THEN
    RAISE EXCEPTION 'watcher_mapping_unavailable' USING ERRCODE='P0001';
  END IF;
  IF adopted_id IS NOT NULL AND (expected_revision IS NOT NULL OR NOT EXISTS(
    SELECT 1 FROM watchers w JOIN jsonb_array_elements(target_rows) v ON w.provider=v->>'provider' AND w.category=v->>'category'
      WHERE w.id=adopted_id AND w.panel_id=config_settings->>'panelId'
      AND NOT EXISTS(SELECT 1 FROM watcher_configuration_targets WHERE watcher_id=w.id))) THEN
    RAISE EXCEPTION 'watcher_adoption_changed' USING ERRCODE='P0001';
  END IF;
  UPDATE watchers SET enabled=0,scan_token=NULL,scan_until=NULL,scan_account=NULL,scan_run_id=NULL
    WHERE id IN (SELECT watcher_id FROM watcher_configuration_targets WHERE configuration_id=config_id);
  UPDATE watcher_configuration_targets SET active=0 WHERE configuration_id=config_id;
  FOR target IN SELECT * FROM jsonb_array_elements(target_rows) LOOP
    SELECT * INTO child FROM watchers WHERE provider=target->>'provider' AND category=target->>'category'
      AND panel_id=config_settings->>'panelId' FOR UPDATE;
    IF FOUND THEN
      child_id:=child.id;
      SELECT configuration_id INTO owner_id FROM watcher_configuration_targets WHERE watcher_id=child.id;
      IF owner_id IS DISTINCT FROM config_id AND (owner_id IS NOT NULL OR child.id IS DISTINCT FROM adopted_id) THEN
        RAISE EXCEPTION 'watcher_target_owned' USING ERRCODE='P0001';
      END IF;
      IF child.scan_until>=stamp THEN RAISE EXCEPTION 'watcher_scan_active' USING ERRCODE='P0001'; END IF;
    ELSE
      child_id:=target->>'id';
      INSERT INTO watchers(id,name,provider,category,panel_id,metadata_mapping_id,quality,baseline,interval_minutes,created_at)
        VALUES(child_id,config_settings->>'name',target->>'provider',target->>'category',config_settings->>'panelId',
          target->>'metadataMappingId',config_settings->>'quality',stamp-stamp%86400,(config_settings->>'intervalMinutes')::bigint,stamp);
    END IF;
    INSERT INTO watcher_configuration_targets(configuration_id,watcher_id,active) VALUES(config_id,child_id,1)
      ON CONFLICT(watcher_id) DO UPDATE SET active=1;
    UPDATE watchers SET name=config_settings->>'name',metadata_mapping_id=target->>'metadataMappingId',quality=config_settings->>'quality',
      interval_minutes=(config_settings->>'intervalMinutes')::bigint,enabled=cfg.enabled,
      next_scan=CASE WHEN cfg.enabled=1 THEN stamp ELSE next_scan END WHERE id=child_id;
  END LOOP;
  UPDATE watcher_configurations SET name=config_settings->>'name',settings=config_settings,
    revision=CASE WHEN expected_revision IS NULL THEN revision ELSE revision+1 END,updated_at=stamp
    WHERE id=config_id RETURNING revision INTO result_revision;
  RETURN result_revision;
END $$;

CREATE FUNCTION flow_control_watcher_configuration(config_id text, expected_revision bigint, operation text, stamp bigint)
  RETURNS bigint LANGUAGE plpgsql AS $$
DECLARE cfg watcher_configurations; result_revision bigint;
BEGIN
  IF operation NOT IN ('start','stop','scan') THEN RAISE EXCEPTION 'watcher_control_invalid' USING ERRCODE='P0001'; END IF;
  SELECT * INTO cfg FROM watcher_configurations WHERE id=config_id FOR UPDATE;
  IF NOT FOUND OR cfg.revision<>expected_revision THEN RAISE EXCEPTION 'watcher_configuration_changed' USING ERRCODE='P0001'; END IF;
  IF operation='scan' AND cfg.enabled<>1 THEN RAISE EXCEPTION 'watcher_stopped' USING ERRCODE='P0001'; END IF;
  PERFORM w.id FROM watchers w JOIN watcher_configuration_targets t ON t.watcher_id=w.id
    WHERE t.configuration_id=config_id ORDER BY w.id FOR UPDATE OF w;
  IF operation<>'stop' AND EXISTS(SELECT 1 FROM watchers w JOIN watcher_configuration_targets t ON t.watcher_id=w.id
    WHERE t.configuration_id=config_id AND t.active=1 AND w.scan_until>=stamp) THEN
    RAISE EXCEPTION 'watcher_scan_active' USING ERRCODE='P0001';
  END IF;
  UPDATE watchers SET enabled=CASE WHEN operation='stop' THEN 0 ELSE 1 END,
    scan_token=CASE WHEN operation='stop' THEN NULL ELSE scan_token END,
    scan_until=CASE WHEN operation='stop' THEN NULL ELSE scan_until END,
    scan_account=CASE WHEN operation='stop' THEN NULL ELSE scan_account END,
    scan_run_id=CASE WHEN operation='stop' THEN NULL ELSE scan_run_id END,
    next_scan=CASE WHEN operation IN ('start','scan') THEN stamp ELSE next_scan END
    WHERE id IN (SELECT watcher_id FROM watcher_configuration_targets WHERE configuration_id=config_id AND active=1);
  IF operation='stop' THEN
    UPDATE jobs SET status=CASE WHEN status='running' THEN 'pause_requested' ELSE 'paused' END,paused_by_watcher=1
      WHERE watcher_id IN (SELECT watcher_id FROM watcher_configuration_targets WHERE configuration_id=config_id AND active=1)
      AND status IN ('queued','running');
  ELSIF operation='start' THEN
    UPDATE jobs SET status=CASE WHEN status='pause_requested' THEN 'running' ELSE 'queued' END,paused_by_watcher=0,available_at=stamp
      WHERE watcher_id IN (SELECT watcher_id FROM watcher_configuration_targets WHERE configuration_id=config_id AND active=1)
      AND status IN ('paused','pause_requested') AND paused_by_watcher=1;
  END IF;
  UPDATE watcher_configurations SET enabled=CASE WHEN operation='stop' THEN 0 ELSE 1 END,revision=revision+1,updated_at=stamp
    WHERE id=config_id RETURNING revision INTO result_revision;
  RETURN result_revision;
END $$;

ALTER TABLE watcher_configurations ENABLE ROW LEVEL SECURITY;
-- Legacy endpoints must lock the same watcher row as configuration adoption.
-- Checking membership in a separate HTTP read would race an adoption/edit.
CREATE FUNCTION flow_mutate_legacy_watcher(target_id text, operation text, stamp bigint, preset_id text DEFAULT NULL)
  RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE current_watcher watchers;
BEGIN
  IF operation NOT IN ('start','stop','scan','mapping') THEN RAISE EXCEPTION 'watcher_control_invalid' USING ERRCODE='P0001'; END IF;
  SELECT * INTO current_watcher FROM watchers WHERE id=target_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'watcher_not_found' USING ERRCODE='P0001'; END IF;
  IF EXISTS(SELECT 1 FROM watcher_configuration_targets WHERE watcher_id=target_id) THEN
    RAISE EXCEPTION 'watcher_configuration_owned' USING ERRCODE='P0001';
  END IF;
  IF operation='scan' AND current_watcher.enabled<>1 THEN RAISE EXCEPTION 'watcher_stopped' USING ERRCODE='P0001'; END IF;
  IF operation='mapping' THEN
    IF current_watcher.scan_until>=stamp THEN RAISE EXCEPTION 'watcher_scan_active' USING ERRCODE='P0001'; END IF;
    UPDATE watchers SET metadata_mapping_id=preset_id WHERE id=target_id RETURNING * INTO current_watcher;
    RETURN to_jsonb(current_watcher);
  END IF;
  IF operation<>'stop' AND current_watcher.metadata_mapping_id IS NULL THEN RAISE EXCEPTION 'watcher_mapping_required' USING ERRCODE='P0001'; END IF;
  UPDATE watchers SET enabled=CASE WHEN operation='start' THEN 1 WHEN operation='stop' THEN 0 ELSE enabled END,
    scan_token=CASE WHEN operation='stop' THEN NULL ELSE scan_token END,
    scan_until=CASE WHEN operation='stop' THEN NULL ELSE scan_until END,
    scan_account=CASE WHEN operation='stop' THEN NULL ELSE scan_account END,
    scan_run_id=CASE WHEN operation='stop' THEN NULL ELSE scan_run_id END,
    next_scan=CASE WHEN operation IN ('start','scan') THEN stamp ELSE next_scan END
    WHERE id=target_id RETURNING * INTO current_watcher;
  IF operation='stop' THEN
    UPDATE jobs SET status=CASE WHEN status='running' THEN 'pause_requested' ELSE 'paused' END,paused_by_watcher=1
      WHERE watcher_id=target_id AND status IN ('queued','running');
  ELSIF operation='start' THEN
    UPDATE jobs SET status=CASE WHEN status='pause_requested' THEN 'running' ELSE 'queued' END,paused_by_watcher=0,available_at=stamp
      WHERE watcher_id=target_id AND status IN ('paused','pause_requested') AND paused_by_watcher=1;
  END IF;
  RETURN to_jsonb(current_watcher);
END $$;
ALTER TABLE watcher_configuration_targets ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON watcher_configurations,watcher_configuration_targets FROM PUBLIC;
REVOKE ALL ON FUNCTION flow_save_watcher_configuration(text,bigint,jsonb,jsonb,text,bigint),
  flow_control_watcher_configuration(text,bigint,text,bigint) FROM PUBLIC;
DO $$ DECLARE role_name text; definition text; BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon','authenticated'] LOOP
    IF EXISTS(SELECT FROM pg_roles WHERE rolname=role_name) THEN
      EXECUTE format('REVOKE ALL ON watcher_configurations,watcher_configuration_targets FROM %I',role_name);
    END IF;
  END LOOP;
  SELECT pg_get_functiondef('flow_reset_workspace(text,text,text)'::regprocedure) INTO definition;
  definition:=replace(definition,'LOCK TABLE metadata_mapping_profiles,','LOCK TABLE watcher_configurations,watcher_configuration_targets,metadata_mapping_profiles,');
  definition:=replace(definition,'TRUNCATE watchers,','TRUNCATE watcher_configuration_targets,watcher_configurations,watchers,');
  definition:=replace(definition,'TRUNCATE transfer_configuration_metadata_mappings,','TRUNCATE watcher_configuration_targets,watcher_configurations,transfer_configuration_metadata_mappings,');
  EXECUTE definition;
END $$;
