ALTER TABLE accounts ADD COLUMN token_refresh_key TEXT;
ALTER TABLE accounts ADD COLUMN token_refresh_until BIGINT;
