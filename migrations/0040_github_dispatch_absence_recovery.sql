ALTER TABLE dispatches ADD COLUMN absence_count smallint NOT NULL DEFAULT 0 CHECK(absence_count BETWEEN 0 AND 2);
ALTER TABLE dispatches ADD COLUMN absence_first_at bigint;
ALTER TABLE dispatches ADD COLUMN absence_last_at bigint;
ALTER TABLE dispatches ADD COLUMN absence_first_evidence jsonb;
ALTER TABLE dispatches ADD COLUMN absence_last_evidence jsonb;
ALTER TABLE dispatches ADD COLUMN retired_at bigint;
ALTER TABLE dispatches ADD COLUMN retirement_reason text;

CREATE INDEX dispatches_absence_recovery
  ON dispatches(account_id,created_at)
  WHERE state<>'completed' AND run_id IS NULL AND kind='dispatch';
