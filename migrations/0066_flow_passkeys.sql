CREATE TABLE flow_passkeys(
 id text PRIMARY KEY,connection_id text NOT NULL REFERENCES flow_auth_accounts(connection_id) ON DELETE CASCADE,
 slot integer NOT NULL CHECK(slot BETWEEN 1 AND 3),name text NOT NULL,rp_id text NOT NULL,
 credential_id text NOT NULL,public_key text NOT NULL,counter bigint NOT NULL CHECK(counter>=0),
 transports jsonb NOT NULL DEFAULT '[]',created_at bigint NOT NULL,last_used_at bigint,
 UNIQUE(connection_id,slot),UNIQUE(rp_id,credential_id)
);
ALTER TABLE flow_auth_challenges DROP CONSTRAINT flow_auth_challenges_purpose_check;
ALTER TABLE flow_auth_challenges ADD CHECK(purpose IN ('setup','login','change','totp','google','passkey-manage','passkey-login'));
CREATE TABLE flow_passkey_challenges(
 id_hash text PRIMARY KEY,binding text NOT NULL,purpose text NOT NULL CHECK(purpose IN ('register','authenticate')),
 connection_id text REFERENCES flow_auth_accounts(connection_id) ON DELETE CASCADE,
 challenge text NOT NULL,origin text NOT NULL,rp_id text NOT NULL,expires_at bigint NOT NULL
);
ALTER TABLE flow_passkeys ENABLE ROW LEVEL SECURITY;
ALTER TABLE flow_passkey_challenges ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON flow_passkeys,flow_passkey_challenges FROM PUBLIC;
DO $$ DECLARE definition text; BEGIN
 IF EXISTS(SELECT FROM pg_roles WHERE rolname='anon') THEN REVOKE ALL ON flow_passkeys,flow_passkey_challenges FROM anon; END IF;
 IF EXISTS(SELECT FROM pg_roles WHERE rolname='authenticated') THEN REVOKE ALL ON flow_passkeys,flow_passkey_challenges FROM authenticated; END IF;
 SELECT pg_get_functiondef('flow_reset_workspace(text,text,text)'::regprocedure) INTO definition;
 definition:=replace(definition,'flow_google_states,','flow_passkey_challenges,flow_passkeys,flow_google_states,');
 EXECUTE definition;
END $$;
