-- migrate: foreign_keys off
-- Keep existing IDs and prevent SQLite from reissuing deleted link IDs.
-- Disabling FK actions for the rebuild preserves link tags and webhook selections.
CREATE TABLE links_new (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    slug          TEXT NOT NULL UNIQUE,
    url           TEXT NOT NULL,
    title         TEXT,
    redirect_type INTEGER NOT NULL DEFAULT 302 CHECK (redirect_type IN (301, 302, 307, 308)),
    expires_at    INTEGER,
    archived      INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
    created_at    INTEGER NOT NULL,
    updated_at    INTEGER NOT NULL,
    track_device  INTEGER NOT NULL DEFAULT 0 CHECK (track_device IN (0, 1)),
    track_mode    TEXT NOT NULL DEFAULT 'speed' CHECK (track_mode IN ('speed', 'complete')),
    kind          TEXT NOT NULL DEFAULT 'link' CHECK (kind IN ('link', 'pixel')),
    email_image   INTEGER NOT NULL DEFAULT 0 CHECK (email_image IN (0, 1)),
    blank_page    INTEGER NOT NULL DEFAULT 0 CHECK (blank_page IN (0, 1))
) STRICT;

INSERT INTO links_new (
    id, slug, url, title, redirect_type, expires_at, archived, created_at,
    updated_at, track_device, track_mode, kind, email_image, blank_page
)
SELECT id, slug, url, title, redirect_type, expires_at, archived, created_at,
       updated_at, track_device, track_mode, kind, email_image, blank_page
FROM links;

DROP TABLE links;
ALTER TABLE links_new RENAME TO links;
CREATE UNIQUE INDEX links_slug_nocase ON links (slug COLLATE NOCASE);

-- The old allocator kept no high-water mark. Start new IDs above 2^48 so
-- stale requests for ordinary pre-upgrade IDs cannot hit new links, even
-- when every old link was deleted. This leaves ample safe JS integer space.
INSERT INTO sqlite_sequence (name, seq)
SELECT 'links', 281474976710656
WHERE NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = 'links');

UPDATE sqlite_sequence SET seq = MAX(seq, 281474976710656) WHERE name = 'links';
