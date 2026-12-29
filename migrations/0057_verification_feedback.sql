ALTER TABLE browser_verifications ADD COLUMN delivered_count integer NOT NULL DEFAULT 0,
  ADD COLUMN widget_error text;
