ALTER TABLE flow_auth_accounts
  ADD COLUMN totp_secret text,
  ADD COLUMN totp_counter bigint,
  ADD COLUMN totp_pending text,
  ADD COLUMN totp_pending_until bigint;
ALTER TABLE flow_auth_challenges DROP CONSTRAINT flow_auth_challenges_purpose_check;
ALTER TABLE flow_auth_challenges ADD CHECK (purpose IN ('setup','login','change','totp'));
