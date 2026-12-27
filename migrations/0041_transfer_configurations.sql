CREATE TABLE transfer_configurations (
  id text PRIMARY KEY,
  name text NOT NULL,
  settings jsonb NOT NULL,
  revision integer NOT NULL DEFAULT 1,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL
);
CREATE TABLE transfer_configuration_jobs (
  configuration_id text NOT NULL REFERENCES transfer_configurations(id) ON DELETE CASCADE,
  job_id text NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  PRIMARY KEY(configuration_id,job_id)
);
CREATE INDEX transfer_configuration_jobs_job ON transfer_configuration_jobs(job_id);
ALTER TABLE transfer_configurations ENABLE ROW LEVEL SECURITY;
ALTER TABLE transfer_configuration_jobs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON transfer_configurations,transfer_configuration_jobs FROM PUBLIC;
DO $$ DECLARE role_name text; definition text; BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon','authenticated'] LOOP
    IF EXISTS(SELECT FROM pg_roles WHERE rolname=role_name) THEN
      EXECUTE format('REVOKE ALL ON transfer_configurations,transfer_configuration_jobs FROM %I',role_name);
    END IF;
  END LOOP;
  SELECT pg_get_functiondef('flow_reset_workspace(text,text,text)'::regprocedure) INTO definition;
  definition:=replace(definition,'LOCK TABLE pool_lock,','LOCK TABLE transfer_configurations,transfer_configuration_jobs,pool_lock,');
  definition:=replace(definition,'TRUNCATE retired_media_audits,','TRUNCATE transfer_configuration_jobs,transfer_configurations,retired_media_audits,');
  definition:=replace(definition,'TRUNCATE panel_group_mappings,','TRUNCATE transfer_configuration_jobs,transfer_configurations,panel_group_mappings,');
  EXECUTE definition;
END $$;
