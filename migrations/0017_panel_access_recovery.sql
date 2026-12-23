-- Throttle live panel checks; this is not an authorization cache or grant.
ALTER TABLE panels ADD COLUMN access_checked_at BIGINT NOT NULL DEFAULT 0;
ALTER TABLE panels ADD COLUMN access_lease_id TEXT;
ALTER TABLE panels ADD COLUMN access_lease_until BIGINT NOT NULL DEFAULT 0;
ALTER TABLE pool_lock ADD COLUMN auto_checked_at BIGINT NOT NULL DEFAULT 0;
