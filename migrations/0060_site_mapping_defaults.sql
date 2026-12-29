CREATE TABLE metadata_site_defaults (
  panel_id text NOT NULL REFERENCES panels(id) ON DELETE CASCADE,
  site text NOT NULL,
  profile_id text NOT NULL,
  FOREIGN KEY(profile_id,panel_id) REFERENCES metadata_mapping_profiles(id,panel_id) ON DELETE CASCADE,
  PRIMARY KEY(panel_id,site)
);
CREATE INDEX metadata_site_defaults_profile ON metadata_site_defaults(profile_id);

ALTER TABLE metadata_site_defaults ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON metadata_site_defaults FROM PUBLIC;
DO $$ DECLARE role_name text; definition text; BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon','authenticated'] LOOP
    IF EXISTS(SELECT FROM pg_roles WHERE rolname=role_name) THEN
      EXECUTE format('REVOKE ALL ON metadata_site_defaults FROM %I',role_name);
    END IF;
  END LOOP;
  SELECT pg_get_functiondef('flow_reset_workspace(text,text,text)'::regprocedure) INTO definition;
  definition:=replace(definition,'metadata_mapping_profiles,','metadata_site_defaults,metadata_mapping_profiles,');
  -- The existing desktop ownership FK also references sessions during full reset.
  definition:=replace(definition,',sessions,flow_operator,',',chrome_desktops,sessions,flow_operator,');
  EXECUTE definition;
END $$;
