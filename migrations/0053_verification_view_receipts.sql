CREATE TABLE browser_verification_views (
  verification_id text NOT NULL REFERENCES browser_verifications(id) ON DELETE CASCADE,
  frame_version integer NOT NULL,
  width integer NOT NULL,
  height integer NOT NULL,
  viewed_at bigint NOT NULL,
  PRIMARY KEY(verification_id,frame_version)
);
CREATE INDEX browser_verification_views_expiry ON browser_verification_views(viewed_at);
ALTER TABLE browser_verification_views ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON browser_verification_views FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS(SELECT FROM pg_roles WHERE rolname='anon') THEN REVOKE ALL ON browser_verification_views FROM anon; END IF;
  IF EXISTS(SELECT FROM pg_roles WHERE rolname='authenticated') THEN REVOKE ALL ON browser_verification_views FROM authenticated; END IF;
END $$;
DO $$ DECLARE definition text; BEGIN
  SELECT pg_get_functiondef('flow_reset_workspace(text,text,text)'::regprocedure) INTO definition;
  definition:=replace(definition,'TRUNCATE ','TRUNCATE browser_verification_views,');
  EXECUTE definition;
END $$;
