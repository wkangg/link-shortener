-- Pixels only: what recorded the view. 'script' is the script tag, 'email' the
-- image in an email, and 'noscript' the same image in a page's <noscript>
-- fallback. NULL on clicks on short links, and on images that didn't say which.
ALTER TABLE clicks ADD COLUMN via TEXT CHECK (via IN ('script', 'email', 'noscript'));

-- Earlier views didn't say. Only the script tag hands out a token, which sets js
-- (0, then 1 once the device report comes back) and is cleared after it's used or
-- expires, so js marks those; the rest (images, and bots on the script tag) stay
-- unknown.
UPDATE clicks SET via = 'script'
WHERE js IS NOT NULL AND link_id IN (SELECT id FROM links WHERE kind = 'pixel');
