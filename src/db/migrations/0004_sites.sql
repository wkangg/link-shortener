-- A link is either a short link that redirects ('link'), or a site that's tracked
-- with a script tag or pixel embedded in its own pages ('site'). A site has no
-- redirect: its slug is the id the snippet carries, and `url` is the site's
-- address, for display. Its page views are stored as clicks, so every report,
-- search, export and webhook works the same for both.
ALTER TABLE links ADD COLUMN kind TEXT NOT NULL DEFAULT 'link'
  CHECK (kind IN ('link', 'site'));

-- Sites only: whether the image pixel (/_/p/<slug>.gif, for emails) records views.
-- Off by default, since anyone with the URL can add views with a bare GET.
ALTER TABLE links ADD COLUMN pixel INTEGER NOT NULL DEFAULT 0 CHECK (pixel IN (0, 1));

-- The path of the page a site's view came from, e.g. "/pricing". NULL on clicks
-- on short links.
ALTER TABLE clicks ADD COLUMN page TEXT;
