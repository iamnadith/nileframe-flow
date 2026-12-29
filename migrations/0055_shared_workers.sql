ALTER TABLE dispatches ADD COLUMN shared_worker integer NOT NULL DEFAULT 0 CHECK(shared_worker IN (0,1));
ALTER TABLE worker_credentials ADD COLUMN shared_worker integer NOT NULL DEFAULT 0 CHECK(shared_worker IN (0,1));
ALTER TABLE browse_runtime ADD COLUMN browser_hash text;
ALTER TABLE browse_runtime ADD COLUMN browser_account text;
ALTER TABLE browse_runtime ADD COLUMN browser_run text;
ALTER TABLE browse_runtime ADD COLUMN browser_until bigint NOT NULL DEFAULT 0;
ALTER TABLE browser_verifications ADD COLUMN scope text NOT NULL DEFAULT 'transfer' CHECK(scope IN ('browse','transfer'));
UPDATE browser_verifications v SET scope=w.purpose FROM worker_credentials w
  WHERE w.account_id=v.account_id AND w.run_id IS NOT DISTINCT FROM v.run_id;
DROP INDEX browser_verifications_one_waiting;
CREATE UNIQUE INDEX browser_verifications_one_waiting ON browser_verifications(account_id,coalesce(run_id,''),scope) WHERE state='waiting';
