-- Keep visible clicks in visitor order for link and pixel counts. The abuse
-- threshold is configurable, so apply it at query time.
CREATE INDEX clicks_visible_visitors
    ON clicks (link_id, visitor_hash, abuse_score, is_datacenter, vpn, is_bot, scraper)
    WHERE is_bot = 0 AND scraper IS NULL AND (is_datacenter = 0 OR vpn IS NOT NULL);
