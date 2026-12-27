CREATE TABLE metadata_mapping_profiles (
  id text PRIMARY KEY, panel_id text NOT NULL REFERENCES panels(id) ON DELETE CASCADE,
  name text NOT NULL, revision bigint NOT NULL DEFAULT 1 CHECK(revision>0),
  definition jsonb NOT NULL, created_at bigint NOT NULL, updated_at bigint NOT NULL
);
CREATE INDEX metadata_mapping_profiles_panel ON metadata_mapping_profiles(panel_id,updated_at DESC);
ALTER TABLE jobs ADD COLUMN metadata_mapping_snapshot jsonb;
ALTER TABLE jobs ADD COLUMN metadata_mapping_revision bigint NOT NULL DEFAULT 0 CHECK(metadata_mapping_revision>=0);

ALTER TABLE watchers ADD COLUMN metadata_mapping_id text REFERENCES metadata_mapping_profiles(id) ON DELETE RESTRICT;

ALTER TABLE metadata_mapping_profiles ADD UNIQUE(id,panel_id);
CREATE TABLE transfer_configuration_metadata_mappings (
  configuration_id text NOT NULL REFERENCES transfer_configurations(id) ON DELETE CASCADE,
  panel_id text NOT NULL, profile_id text NOT NULL,
  PRIMARY KEY(configuration_id,panel_id),
  FOREIGN KEY(profile_id,panel_id) REFERENCES metadata_mapping_profiles(id,panel_id) ON DELETE RESTRICT
);
ALTER TABLE transfer_configuration_metadata_mappings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON transfer_configuration_metadata_mappings FROM PUBLIC;
ALTER TABLE metadata_mapping_profiles ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON metadata_mapping_profiles FROM PUBLIC;
DO $$ DECLARE role_name text; definition text; BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon','authenticated'] LOOP
    IF EXISTS(SELECT FROM pg_roles WHERE rolname=role_name) THEN
      EXECUTE format('REVOKE ALL ON metadata_mapping_profiles,transfer_configuration_metadata_mappings FROM %I',role_name);
    END IF;
  END LOOP;
  SELECT pg_get_functiondef('flow_reset_workspace(text,text,text)'::regprocedure) INTO definition;
  definition:=replace(definition,'LOCK TABLE transfer_configurations,','LOCK TABLE metadata_mapping_profiles,transfer_configuration_metadata_mappings,transfer_configurations,');
  definition:=replace(definition,'TRUNCATE transfer_configuration_jobs,transfer_configurations,panel_group_mappings,','TRUNCATE watchers,metadata_mapping_profiles,transfer_configuration_metadata_mappings,transfer_configuration_jobs,transfer_configurations,panel_group_mappings,');
  definition:=replace(definition,'TRUNCATE transfer_configuration_jobs,','TRUNCATE transfer_configuration_metadata_mappings,transfer_configuration_jobs,');
  EXECUTE definition;
END $$;
