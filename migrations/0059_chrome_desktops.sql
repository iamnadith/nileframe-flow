CREATE TABLE chrome_desktops (
  owner_hash text NOT NULL REFERENCES sessions(hash) ON DELETE CASCADE,
  slot integer NOT NULL CHECK (slot BETWEEN 1 AND 3),
  id text NOT NULL UNIQUE,
  origin text NOT NULL,
  user_id text,
  kasm_id text,
  created_at bigint NOT NULL,
  PRIMARY KEY(owner_hash,slot)
);
ALTER TABLE chrome_desktops ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON chrome_desktops FROM PUBLIC;
