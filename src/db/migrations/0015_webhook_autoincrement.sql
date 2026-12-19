-- Preserve the existing IDs while making future automatically assigned IDs non-reusable.
-- Rename the old tables together so their foreign keys keep pointing at the old parent.
ALTER TABLE webhook_endpoint_links RENAME TO old_webhook_endpoint_links;
ALTER TABLE webhook_events RENAME TO old_webhook_events;
ALTER TABLE webhook_endpoints RENAME TO old_webhook_endpoints;

CREATE TABLE webhook_endpoints (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    kind            TEXT    NOT NULL CHECK (kind IN ('standard', 'discord')),
    url             TEXT    NOT NULL,
    description     TEXT,
    secret          TEXT,                                -- whsec_<base64>; NULL for discord
    enabled         INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
    -- JSON array of link tags.
    tags            TEXT    NOT NULL DEFAULT '[]',
    include_ip      INTEGER NOT NULL DEFAULT 0 CHECK (include_ip IN (0, 1)),
    -- Why the endpoint was turned off automatically (e.g. too many failures).
    disabled_reason TEXT,
    -- Start of the current run of failed attempts (unix ms); NULL after a success.
    failing_since   INTEGER,
    created_at      INTEGER NOT NULL,                    -- unix ms
    updated_at      INTEGER NOT NULL,                    -- unix ms
    -- 1 = clicks on every link; 0 = only the links in webhook_endpoint_links and
    -- links with one of the endpoint's tags.
    all_links       INTEGER NOT NULL DEFAULT 1 CHECK (all_links IN (0, 1)),
    filter          TEXT,
    -- Incremented when enabling resets the failure streak.
    failure_streak_revision INTEGER NOT NULL DEFAULT 0
) STRICT;

CREATE TABLE webhook_events (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    endpoint_id INTEGER NOT NULL REFERENCES webhook_endpoints (id) ON DELETE CASCADE,
    type        TEXT    NOT NULL DEFAULT 'link.clicked', -- link.clicked | webhook.test
    click_id    INTEGER,                                 -- NULL for test events
    event_id    TEXT    NOT NULL,                        -- webhook-id header; stable across retries
    status      TEXT    NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending', 'delivered', 'skipped', 'failed')),
    due_at      INTEGER NOT NULL,                        -- unix ms; next attempt for pending events
    attempts    INTEGER NOT NULL DEFAULT 0,
    last_status INTEGER,                                 -- HTTP status of the last attempt
    last_error  TEXT,                                    -- why it failed or was skipped
    created_at  INTEGER NOT NULL,                        -- unix ms
    finished_at INTEGER                                  -- unix ms; when it left `pending`
) STRICT;

CREATE TABLE webhook_endpoint_links (
    endpoint_id INTEGER NOT NULL REFERENCES webhook_endpoints (id) ON DELETE CASCADE,
    link_id     INTEGER NOT NULL REFERENCES links (id) ON DELETE CASCADE,
    PRIMARY KEY (endpoint_id, link_id)
) STRICT, WITHOUT ROWID;

INSERT INTO webhook_endpoints (
    id, kind, url, description, secret, enabled, tags, include_ip, disabled_reason,
    failing_since, created_at, updated_at, all_links, filter
)
SELECT id, kind, url, description, secret, enabled, tags, include_ip, disabled_reason,
       failing_since, created_at, updated_at, all_links, filter
FROM old_webhook_endpoints;

INSERT INTO webhook_events (
    id, endpoint_id, type, click_id, event_id, status, due_at, attempts,
    last_status, last_error, created_at, finished_at
)
SELECT id, endpoint_id, type, click_id, event_id, status, due_at, attempts,
       last_status, last_error, created_at, finished_at
FROM old_webhook_events;

INSERT INTO webhook_endpoint_links (endpoint_id, link_id)
SELECT endpoint_id, link_id FROM old_webhook_endpoint_links;

DROP TABLE old_webhook_endpoint_links;
DROP TABLE old_webhook_events;
DROP TABLE old_webhook_endpoints;

CREATE INDEX webhook_events_due ON webhook_events (due_at) WHERE status = 'pending';
CREATE INDEX webhook_events_endpoint ON webhook_events (endpoint_id, id);
CREATE INDEX webhook_events_finished ON webhook_events (finished_at) WHERE finished_at IS NOT NULL;
CREATE INDEX webhook_endpoint_links_link ON webhook_endpoint_links (link_id);
-- The rowid (event id) breaks ties for ORDER BY due_at, id within an endpoint.
CREATE INDEX webhook_pending_endpoint_due ON webhook_events (endpoint_id, due_at) WHERE status = 'pending';
-- Cover dashboard counts and the latest finished event for each endpoint.
CREATE INDEX webhook_events_endpoint_finished
    ON webhook_events (endpoint_id, finished_at, id, status)
    WHERE finished_at IS NOT NULL;
