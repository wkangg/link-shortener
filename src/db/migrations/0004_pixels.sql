-- A link is either a short link that redirects ('link'), or a pixel ('pixel'): a
-- script tag embedded in a website's own pages, and optionally an image for emails.
-- A pixel has no redirect: its slug is the id the snippet carries, its `title` is
-- its (required) label, and its `url` is empty. Its views are stored as clicks, so
-- every report, search, export and webhook works the same for both.
ALTER TABLE links ADD COLUMN kind TEXT NOT NULL DEFAULT 'link'
  CHECK (kind IN ('link', 'pixel'));

-- Pixels only: whether the email image (/_/p/<slug>.gif) records views. Off by
-- default, since anyone with the URL can add views with a bare GET.
ALTER TABLE links ADD COLUMN email_image INTEGER NOT NULL DEFAULT 0 CHECK (email_image IN (0, 1));

-- The path of the page a pixel's view came from, e.g. "/pricing". NULL on clicks
-- on short links.
ALTER TABLE clicks ADD COLUMN page TEXT;
