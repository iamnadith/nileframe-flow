ALTER TABLE flow_auth_accounts ADD COLUMN google_subject text;
CREATE UNIQUE INDEX flow_auth_google_subject ON flow_auth_accounts(google_subject) WHERE google_subject IS NOT NULL;
ALTER TABLE flow_auth_challenges ADD COLUMN provider_subject text;
ALTER TABLE flow_auth_challenges DROP CONSTRAINT flow_auth_challenges_purpose_check;
ALTER TABLE flow_auth_challenges ADD CHECK (purpose IN ('setup','login','change','totp','google'));
CREATE TABLE flow_google_states(id_hash text PRIMARY KEY,binding text NOT NULL,verifier text NOT NULL,nonce text NOT NULL,expires_at bigint NOT NULL);
ALTER TABLE flow_google_states ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON flow_google_states FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS(SELECT FROM pg_roles WHERE rolname='anon') THEN REVOKE ALL ON flow_google_states FROM anon; END IF;
  IF EXISTS(SELECT FROM pg_roles WHERE rolname='authenticated') THEN REVOKE ALL ON flow_google_states FROM authenticated; END IF;
END $$;
DO $$ DECLARE definition text; BEGIN
  SELECT pg_get_functiondef('flow_reset_workspace(text,text,text)'::regprocedure) INTO definition;
  definition:=replace(definition,'flow_auth_challenges,','flow_google_states,flow_auth_challenges,');
  EXECUTE definition;
END $$;
