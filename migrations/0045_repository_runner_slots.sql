-- Actions concurrency groups belong to a repository. Historical reservations
-- still reduce admissionBudget across the whole account; they must not also
-- collide with a different repository's physical slot number.
CREATE UNIQUE INDEX dispatches_repository_slot_owner
  ON dispatches(account_id,coalesce(repository_id,''),slot)
  WHERE state<>'completed' AND kind='dispatch' AND slot IS NOT NULL;
DROP INDEX dispatches_slot_owner;
