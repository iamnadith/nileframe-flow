-- Runner ownership outlives execution/token TTLs. A queued GitHub run can start
-- later; only a confirmed terminal run or explicit rejected POST releases it.
ALTER TABLE accounts ADD COLUMN capacity_protocol integer NOT NULL DEFAULT 0 CHECK(capacity_protocol IN (0,1));
ALTER TABLE accounts ADD COLUMN capacity_checked_at bigint;
ALTER TABLE worker_workflows ADD COLUMN capacity_protocol integer NOT NULL DEFAULT 0 CHECK(capacity_protocol IN (0,1));
ALTER TABLE dispatches ADD COLUMN repository_id text;
ALTER TABLE dispatches ADD COLUMN slot smallint CHECK(slot BETWEEN 1 AND 5);
ALTER TABLE dispatches ADD COLUMN capacity_protocol integer NOT NULL DEFAULT 0 CHECK(capacity_protocol IN (0,1));
ALTER TABLE dispatches ADD COLUMN kind text NOT NULL DEFAULT 'dispatch' CHECK(kind IN ('dispatch','probe','external'));
UPDATE dispatches d SET repository_id=a.repository_id FROM accounts a WHERE a.id=d.account_id;
CREATE UNIQUE INDEX dispatches_slot_owner ON dispatches(account_id,slot)
  WHERE state<>'completed' AND kind='dispatch' AND slot IS NOT NULL;
-- Historical duplicate observations remain conservative reservations; do not
-- discard their dispatch identities or fail installation because of them.
CREATE INDEX dispatches_repository_run ON dispatches(repository_id,run_id) WHERE run_id IS NOT NULL;
CREATE INDEX dispatches_retirement ON dispatches(account_id,repository_id) WHERE state<>'completed';
-- Retain the last observed runs, including scheduled probes, through migration.
-- This is not treated as a complete inventory: activation still needs GitHub.
CREATE FUNCTION pg_temp.flow_runner_cache(value text) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE parsed jsonb;
BEGIN
  parsed:=value::jsonb;
  IF jsonb_typeof(parsed)='array' THEN RETURN parsed; END IF;
  RETURN NULL;
EXCEPTION WHEN invalid_text_representation THEN RETURN NULL;
END $$;
UPDATE accounts SET last_error='Runner history cache is invalid; GitHub inventory is required before activation.'
WHERE pg_temp.flow_runner_cache(runs) IS NULL;
INSERT INTO dispatches(id,account_id,state,run_id,created_at,updated_at,repository_id,kind)
SELECT 'run:'||a.repository_id||':'||(r->>'id'),a.id,'observed',r->>'id',a.updated_at,a.updated_at,a.repository_id,'external'
FROM accounts a CROSS JOIN LATERAL jsonb_array_elements(coalesce(pg_temp.flow_runner_cache(a.runs),'[]'::jsonb)) r
WHERE a.repository_id IS NOT NULL AND r->>'id' ~ '^[0-9]+$' AND coalesce(r->>'status','')<>'completed'
  AND NOT EXISTS(SELECT 1 FROM dispatches d WHERE d.repository_id=a.repository_id AND d.run_id=r->>'id')
ON CONFLICT DO NOTHING;
