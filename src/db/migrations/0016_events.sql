-- Pixels only: what a visitor did on a page, beyond opening it.

-- The id a page's script reports events with. Unlike `token` it isn't cleared, since
-- a page reports for as long as it's open, and a purchase can arrive days later.
ALTER TABLE clicks ADD COLUMN view TEXT;
-- Random id the site keeps in localStorage, replaced after 30 minutes without activity.
ALTER TABLE clicks ADD COLUMN session TEXT;
-- How long the page was in view, leaving out time the visitor was idle.
ALTER TABLE clicks ADD COLUMN engaged_ms INTEGER;

CREATE INDEX clicks_view ON clicks (view) WHERE view IS NOT NULL;
CREATE INDEX clicks_session ON clicks (link_id, session) WHERE session IS NOT NULL;

-- One row per event. It belongs to a page view, so an event is filtered (bots, country,
-- UTM tags, ...) the way its view is, and is deleted with it.
CREATE TABLE events (
    id       INTEGER PRIMARY KEY,
    click_id INTEGER NOT NULL,
    event_id TEXT    NOT NULL,          -- the sender's id; a retried event is stored once
    ts       INTEGER NOT NULL,          -- unix ms
    name     TEXT    NOT NULL,          -- link_click, product_added_to_cart, ...
    label    TEXT,                      -- what it was about: link text, product, search term
    value    INTEGER,                   -- amount in the currency's smallest unit (cents)
    currency TEXT,                      -- ISO 4217, upper case
    props    TEXT,                      -- JSON object of the other properties
    UNIQUE (click_id, name, event_id)
) STRICT;

CREATE INDEX events_name ON events (name, click_id);
CREATE INDEX events_order ON events (event_id) WHERE name = 'checkout_completed';
