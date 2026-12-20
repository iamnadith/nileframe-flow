CREATE TABLE settings (id BIGINT PRIMARY KEY CHECK(id=1), value TEXT NOT NULL, updated_at BIGINT NOT NULL);
CREATE TABLE sessions (hash TEXT PRIMARY KEY, expires_at BIGINT NOT NULL);
CREATE INDEX sessions_expiry ON sessions(expires_at);
CREATE TABLE oauth_states (hash TEXT PRIMARY KEY, session_hash TEXT NOT NULL, verifier TEXT NOT NULL, expires_at BIGINT NOT NULL, dashboard TEXT NOT NULL, enrollment BIGINT NOT NULL DEFAULT 0);
CREATE TABLE connections (id TEXT PRIMARY KEY, dashboard TEXT NOT NULL, subject TEXT NOT NULL, name TEXT NOT NULL,
  tokens TEXT NOT NULL, expires_at BIGINT NOT NULL, refresh_lock TEXT, refresh_until BIGINT, status TEXT NOT NULL DEFAULT 'connected');
CREATE TABLE panels (id TEXT PRIMARY KEY, connection_id TEXT NOT NULL REFERENCES connections(id), name TEXT NOT NULL, origin TEXT NOT NULL,
  installation_id TEXT NOT NULL, role TEXT NOT NULL, enabled BIGINT NOT NULL DEFAULT 1, UNIQUE(connection_id,installation_id));
CREATE TABLE accounts (id TEXT PRIMARY KEY, login TEXT NOT NULL UNIQUE, token TEXT NOT NULL, repository TEXT, repository_id TEXT, branch TEXT NOT NULL DEFAULT 'main',
  enabled BIGINT NOT NULL DEFAULT 1, max_workers BIGINT NOT NULL DEFAULT 1, state TEXT NOT NULL DEFAULT 'connected', updated_at BIGINT NOT NULL);
CREATE TABLE worker_credentials (hash TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES accounts(id), expires_at BIGINT NOT NULL, run_id TEXT);
CREATE TABLE watchers (id TEXT PRIMARY KEY, name TEXT NOT NULL, provider TEXT NOT NULL, category TEXT NOT NULL,
  panel_id TEXT NOT NULL REFERENCES panels(id), enabled BIGINT NOT NULL DEFAULT 0, baseline BIGINT NOT NULL, interval_minutes BIGINT NOT NULL DEFAULT 1440,
  last_scan BIGINT, next_scan BIGINT, scan_token TEXT, scan_until BIGINT, scan_account TEXT, scan_error TEXT, created_at BIGINT NOT NULL,
  UNIQUE(provider,category,panel_id));
CREATE TABLE jobs (id TEXT PRIMARY KEY, asset_id TEXT NOT NULL UNIQUE, upload_id TEXT NOT NULL UNIQUE,
  source_key TEXT NOT NULL, source_url TEXT NOT NULL, quality TEXT NOT NULL, title TEXT NOT NULL, reference_code TEXT NOT NULL DEFAULT '',
  panel_id TEXT NOT NULL REFERENCES panels(id), watcher_id TEXT REFERENCES watchers(id), kind TEXT NOT NULL DEFAULT 'download',
  status TEXT NOT NULL DEFAULT 'queued', stage TEXT NOT NULL DEFAULT 'queued', priority BIGINT NOT NULL DEFAULT 0,
  generation BIGINT NOT NULL DEFAULT 0, claim_hash TEXT, worker_id TEXT, account_id TEXT REFERENCES accounts(id), lease_until BIGINT,
  attempts BIGINT NOT NULL DEFAULT 0, max_attempts BIGINT NOT NULL DEFAULT 5, available_at BIGINT NOT NULL,
  bytes BIGINT NOT NULL DEFAULT 0, total_bytes BIGINT, sha256 TEXT, media_id TEXT, object_key TEXT, metadata_revision BIGINT,
  metadata TEXT NOT NULL DEFAULT '{}', upload_input TEXT, metadata_version BIGINT NOT NULL DEFAULT 0,
  metadata_synced_version BIGINT NOT NULL DEFAULT -1, metadata_status TEXT NOT NULL DEFAULT 'pending', metadata_receipt TEXT,
  error TEXT, paused_by_watcher BIGINT NOT NULL DEFAULT 0, created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL,
  UNIQUE(source_key,quality,panel_id));
CREATE INDEX jobs_claim ON jobs(status,available_at,priority,created_at);
CREATE INDEX jobs_lease ON jobs(status,lease_until);
CREATE TABLE events (id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY, job_id TEXT REFERENCES jobs(id), kind TEXT NOT NULL, data TEXT NOT NULL,
  dedupe TEXT UNIQUE, created_at BIGINT NOT NULL);
CREATE INDEX events_job ON events(job_id,id);
CREATE TABLE dispatches (id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES accounts(id), state TEXT NOT NULL,
  run_id TEXT, created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL);
CREATE INDEX dispatches_account ON dispatches(account_id,state,created_at);
CREATE TABLE metadata_candidates (id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES jobs(id), provider TEXT NOT NULL,
  reference_code TEXT NOT NULL, data TEXT NOT NULL, provenance TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'review', created_at BIGINT NOT NULL);
CREATE TABLE metadata_tasks (id TEXT PRIMARY KEY,job_id TEXT NOT NULL UNIQUE REFERENCES jobs(id),status TEXT NOT NULL DEFAULT 'queued',claim_hash TEXT,account_id TEXT,lease_until BIGINT,error TEXT,created_at BIGINT NOT NULL);
CREATE TABLE discoveries (watcher_id TEXT NOT NULL REFERENCES watchers(id),source_url TEXT NOT NULL,data TEXT NOT NULL,state TEXT NOT NULL,first_seen BIGINT NOT NULL,PRIMARY KEY(watcher_id,source_url));
