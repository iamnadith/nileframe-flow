CREATE TABLE source_pages (
  id text PRIMARY KEY,
  cache_key text NOT NULL UNIQUE,
  provider text NOT NULL,
  category text NOT NULL,
  search_query text NOT NULL DEFAULT '',
  page_number integer NOT NULL CHECK(page_number BETWEEN 1 AND 10000),
  page_offset integer NOT NULL DEFAULT 0 CHECK(page_offset BETWEEN 0 AND 100000),
  status text NOT NULL DEFAULT 'queued',
  items text NOT NULL DEFAULT '[]',
  has_next boolean NOT NULL DEFAULT false,
  next_offset integer,
  error text,
  account_id text REFERENCES accounts(id),
  claim_hash text,
  lease_until bigint,
  attempts integer NOT NULL DEFAULT 0,
  fetched_at bigint,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL
);
CREATE INDEX source_pages_claim ON source_pages(status,lease_until,created_at);
ALTER TABLE source_pages ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON source_pages FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS(SELECT FROM pg_roles WHERE rolname='anon') THEN
    REVOKE ALL ON source_pages FROM anon;
  END IF;
  IF EXISTS(SELECT FROM pg_roles WHERE rolname='authenticated') THEN
    REVOKE ALL ON source_pages FROM authenticated;
  END IF;
END $$;
ALTER TABLE accounts ADD COLUMN worker_version text NOT NULL DEFAULT '';
