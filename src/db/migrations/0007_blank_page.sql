-- The device-signals page (track_device = 1) shows nothing, so the visitor sees what
-- looks like the browser still loading instead of a "Redirecting to …" line.
ALTER TABLE links ADD COLUMN blank_page INTEGER NOT NULL DEFAULT 0
  CHECK (blank_page IN (0, 1));
