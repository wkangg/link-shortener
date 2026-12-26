-- Webhooks for site events (0016), chosen by name for each endpoint.

-- 1 = send clicks and page views, as every endpoint did until now.
ALTER TABLE webhook_endpoints ADD COLUMN clicks INTEGER NOT NULL DEFAULT 1 CHECK (clicks IN (0, 1));
-- JSON array of the names of the site events to send.
ALTER TABLE webhook_endpoints ADD COLUMN site_events TEXT NOT NULL DEFAULT '[]';

-- The `events` row a `site.event` webhook is about; click_id is its page view.
ALTER TABLE webhook_events ADD COLUMN site_event_id INTEGER;
-- The site (links.id) it happened on; NULL for other webhooks.
ALTER TABLE webhook_events ADD COLUMN site_id INTEGER;

-- For the limits on what a page can queue: per page view, and waiting per site. The
-- counts never read the table.
CREATE INDEX webhook_events_view ON webhook_events (endpoint_id, click_id, site_event_id)
    WHERE site_event_id IS NOT NULL;
CREATE INDEX webhook_events_site_pending ON webhook_events (endpoint_id, site_id, attempts)
    WHERE status = 'pending' AND site_id IS NOT NULL;
