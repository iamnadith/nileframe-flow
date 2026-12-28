CREATE TABLE browser_verifications (
  id text PRIMARY KEY,
  account_id text NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  run_id text,
  provider text NOT NULL,
  state text NOT NULL DEFAULT 'waiting' CHECK(state IN ('waiting','completed','cancelled','expired')),
  frame text,
  width integer NOT NULL DEFAULT 1280,
  height integer NOT NULL DEFAULT 720,
  frame_version integer NOT NULL DEFAULT 0,
  viewed_at bigint NOT NULL DEFAULT 0,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL,
  expires_at bigint NOT NULL
);
CREATE INDEX browser_verifications_active ON browser_verifications(state,expires_at);
CREATE UNIQUE INDEX browser_verifications_one_waiting ON browser_verifications(account_id,coalesce(run_id,'')) WHERE state='waiting';
CREATE TABLE browser_verification_inputs (
  id bigserial PRIMARY KEY,
  verification_id text NOT NULL REFERENCES browser_verifications(id) ON DELETE CASCADE,
  frame_version integer NOT NULL,
  kind text NOT NULL CHECK(kind IN ('click','key')),
  x integer,
  y integer,
  key text,
  created_at bigint NOT NULL
);
ALTER TABLE browser_verifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE browser_verification_inputs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON browser_verifications,browser_verification_inputs FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS(SELECT FROM pg_roles WHERE rolname='anon') THEN REVOKE ALL ON browser_verifications,browser_verification_inputs FROM anon; END IF;
  IF EXISTS(SELECT FROM pg_roles WHERE rolname='authenticated') THEN REVOKE ALL ON browser_verifications,browser_verification_inputs FROM authenticated; END IF;
END $$;
DO $$
DECLARE definition text;
BEGIN
  SELECT pg_get_functiondef('flow_reset_workspace(text,text,text)'::regprocedure) INTO definition;
  definition:=replace(definition,'TRUNCATE ','TRUNCATE browser_verification_inputs,browser_verifications,');
  EXECUTE definition;
END $$;
