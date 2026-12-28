-- Idle time keeps an existing browser warm; it must not launch a new one.
ALTER TABLE browse_runtime ADD COLUMN manual_start_pending integer NOT NULL DEFAULT 0
  CHECK(manual_start_pending IN (0,1));
