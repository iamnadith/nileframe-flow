CREATE TABLE library_movies (
  reference_code text PRIMARY KEY,
  title text NOT NULL,
  patch jsonb NOT NULL DEFAULT '{}',
  project_data jsonb NOT NULL DEFAULT '{}',
  provenance jsonb NOT NULL DEFAULT '{}',
  display_priority integer NOT NULL DEFAULT 0,
  updated_at bigint NOT NULL
);
CREATE TABLE library_entities (
  id text PRIMARY KEY,
  kind text NOT NULL CHECK(kind IN ('performer','studio','series','tag','director','label')),
  provider text NOT NULL,
  source_id text NOT NULL,
  name text NOT NULL,
  original_name text,
  source_url text,
  image_url text,
  display_priority integer NOT NULL DEFAULT 0,
  updated_at bigint NOT NULL,
  UNIQUE(kind,provider,source_id)
);
CREATE INDEX library_entities_kind ON library_entities(kind,name,id);
CREATE TABLE library_entity_aliases (
  entity_id text NOT NULL REFERENCES library_entities(id) ON DELETE CASCADE,
  alias text NOT NULL,
  PRIMARY KEY(entity_id,alias)
);
CREATE TABLE library_assets (
  asset_id text PRIMARY KEY,
  job_id text NOT NULL UNIQUE REFERENCES jobs(id) ON DELETE CASCADE,
  upload_id text NOT NULL UNIQUE,
  panel_id text NOT NULL REFERENCES panels(id),
  media_id text,
  reference_code text REFERENCES library_movies(reference_code),
  indexed_version bigint NOT NULL,
  signature text NOT NULL,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL
);
CREATE INDEX library_assets_movie ON library_assets(reference_code,job_id);
CREATE TABLE library_asset_entities (
  asset_id text NOT NULL REFERENCES library_assets(asset_id) ON DELETE CASCADE,
  entity_id text NOT NULL REFERENCES library_entities(id),
  PRIMARY KEY(asset_id,entity_id)
);
CREATE INDEX library_entity_assets ON library_asset_entities(entity_id,asset_id);
CREATE VIEW library_movie_entities AS
  SELECT DISTINCT a.reference_code,l.entity_id FROM library_assets a
  JOIN library_asset_entities l ON l.asset_id=a.asset_id
  JOIN jobs j ON j.id=a.job_id AND j.metadata_version=a.indexed_version
  WHERE a.reference_code IS NOT NULL;
REVOKE ALL ON library_movie_entities FROM PUBLIC;
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['library_movies','library_entities','library_entity_aliases','library_assets','library_asset_entities']
  LOOP
    EXECUTE format('ALTER TABLE %I.%I ENABLE ROW LEVEL SECURITY',current_schema(),t);
    EXECUTE format('REVOKE ALL ON TABLE %I.%I FROM PUBLIC',current_schema(),t);
    IF EXISTS(SELECT FROM pg_roles WHERE rolname='anon') THEN
      EXECUTE format('REVOKE ALL ON TABLE %I.%I FROM anon',current_schema(),t);
    END IF;
    IF EXISTS(SELECT FROM pg_roles WHERE rolname='authenticated') THEN
      EXECUTE format('REVOKE ALL ON TABLE %I.%I FROM authenticated',current_schema(),t);
    END IF;
  END LOOP;
  IF EXISTS(SELECT FROM pg_roles WHERE rolname='anon') THEN REVOKE ALL ON library_movie_entities FROM anon; END IF;
  IF EXISTS(SELECT FROM pg_roles WHERE rolname='authenticated') THEN REVOKE ALL ON library_movie_entities FROM authenticated; END IF;
END $$;
