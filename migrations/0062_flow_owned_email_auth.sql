CREATE TABLE flow_auth_accounts (
  connection_id text PRIMARY KEY REFERENCES connections(id) ON DELETE CASCADE,
  email text NOT NULL,
  password_hash text,
  salt text,
  email_verified_at bigint,
  last_email_at bigint,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL,
  CHECK ((password_hash IS NULL) = (salt IS NULL))
);
CREATE UNIQUE INDEX flow_auth_accounts_email ON flow_auth_accounts (lower(email));

CREATE TABLE flow_auth_challenges (
  id_hash text PRIMARY KEY,
  connection_id text NOT NULL REFERENCES flow_auth_accounts(connection_id) ON DELETE CASCADE,
  code_hash text NOT NULL,
  purpose text NOT NULL CHECK (purpose IN ('setup','login','change')),
  expires_at bigint NOT NULL,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 5),
  verified_at bigint,
  used_at bigint,
  created_at bigint NOT NULL
);
CREATE INDEX flow_auth_challenges_account ON flow_auth_challenges(connection_id,created_at DESC);

ALTER TABLE flow_auth_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE flow_auth_challenges ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON flow_auth_accounts,flow_auth_challenges FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname='anon') THEN
    REVOKE ALL ON flow_auth_accounts,flow_auth_challenges FROM anon;
  END IF;
  IF EXISTS (SELECT FROM pg_roles WHERE rolname='authenticated') THEN
    REVOKE ALL ON flow_auth_accounts,flow_auth_challenges FROM authenticated;
  END IF;
END $$;

DO $$
DECLARE definition text;
BEGIN
  SELECT pg_get_functiondef('flow_reset_workspace(text,text,text)'::regprocedure) INTO definition;
  definition:=replace(definition,'library_movies,panels,connections,settings,',
    'library_movies,flow_auth_challenges,flow_auth_accounts,panels,connections,settings,');
  definition:=replace(definition,'TRUNCATE flow_auth_challenges,flow_auth_accounts,browser_verification_views,browser_verification_inputs,browser_verifications,',
    'TRUNCATE browser_verification_views,browser_verification_inputs,browser_verifications,');
  definition:=replace(definition,'IF reset_mode=''factory'' THEN
        UPDATE metadata_preferences SET auto_fetch_new=1 WHERE id=1;
        TRUNCATE browser_verification_views,browser_verification_inputs,browser_verifications,',
    'IF reset_mode=''factory'' THEN
        UPDATE metadata_preferences SET auto_fetch_new=1 WHERE id=1;
        TRUNCATE flow_auth_challenges,flow_auth_accounts,browser_verification_views,browser_verification_inputs,browser_verifications,');
  EXECUTE definition;
END $$;
