CREATE TABLE flow_operator (
  id smallint PRIMARY KEY CHECK (id=1),
  username text NOT NULL,
  password_hash text NOT NULL,
  salt text NOT NULL
);
CREATE TABLE flow_login_limit (
  id smallint PRIMARY KEY CHECK (id=1),
  attempts integer NOT NULL,
  expires_at bigint NOT NULL
);
ALTER TABLE flow_operator ENABLE ROW LEVEL SECURITY;
ALTER TABLE flow_login_limit ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON flow_operator, flow_login_limit FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname='anon') THEN
    REVOKE ALL ON flow_operator, flow_login_limit FROM anon;
  END IF;
  IF EXISTS (SELECT FROM pg_roles WHERE rolname='authenticated') THEN
    REVOKE ALL ON flow_operator, flow_login_limit FROM authenticated;
  END IF;
END $$;
-- Sessions issued before the first administrator was created are obsolete.
DELETE FROM sessions;
DELETE FROM oauth_states;
DELETE FROM github_states;
