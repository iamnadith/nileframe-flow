-- Historical dispatches keep their ownership. NULL admission provenance means
-- one quarantined single-job reservation, not an expired or reusable slot.
ALTER TABLE accounts ADD COLUMN runner_slots integer NOT NULL DEFAULT 5 CHECK(runner_slots BETWEEN 0 AND 5);
ALTER TABLE worker_workflows ADD COLUMN runner_slots integer NOT NULL DEFAULT 5 CHECK(runner_slots BETWEEN 0 AND 5);
ALTER TABLE dispatches ADD COLUMN admission_sha text;
ALTER TABLE dispatches ADD COLUMN runner_slots integer CHECK(runner_slots BETWEEN 0 AND 5);
