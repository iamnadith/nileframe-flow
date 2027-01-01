ALTER TABLE flow_auth_accounts ADD COLUMN totp_recovery jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE flow_auth_accounts ADD CHECK (jsonb_typeof(totp_recovery)='array');
