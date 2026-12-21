CREATE TABLE panel_group_mappings (
  panel_id text PRIMARY KEY REFERENCES panels(id) ON DELETE CASCADE,
  mappings jsonb NOT NULL DEFAULT '{}'::jsonb CHECK(jsonb_typeof(mappings)='object'),
  version bigint NOT NULL CHECK(version>0),
  catalog_revision bigint CHECK(catalog_revision>=0),
  change_id text NOT NULL,
  updated_at bigint NOT NULL
);
ALTER TABLE panel_group_mappings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON panel_group_mappings FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS(SELECT FROM pg_roles WHERE rolname='anon') THEN
    REVOKE ALL ON panel_group_mappings FROM anon;
  END IF;
  IF EXISTS(SELECT FROM pg_roles WHERE rolname='authenticated') THEN
    REVOKE ALL ON panel_group_mappings FROM authenticated;
  END IF;
END $$;
